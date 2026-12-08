/**
 * PCDT (Ministério da Saúde) → indicações (guideline_supported, com CID) e regimes posológicos.
 * Extração assistida por Gemini (gateway voither → Vertex) com verificação literal:
 * cada regime só entra se o trecho citado existir no texto do PDF oficial; cada CID só entra se existir em cid10.
 * Tudo entra como asserção `draft` com evidência (trecho + localizador).
 * RENAME → fato `rename_listing` por correspondência determinística de nome.
 */
import { z } from "zod";
import { all, first, normalizeCid, normalizeTerm, stableId } from "../lib/core";
import { generateStructured } from "../lib/model";
import { pdfText } from "./controlados";
import { assertionStatements, getRaw, runBatches } from "./store";

export const PCDT_BASE = "https://www.gov.br/saude/pt-br/assuntos/pcdt";
const LETTERS = "abcdefghijlmnoprstuv".split("");

export async function discoverPcdts(opts: { letras?: string[]; slugs?: string[] } = {}): Promise<{ slug: string; letter: string; url: string; title: string }[]> {
  const out: { slug: string; letter: string; url: string; title: string }[] = [];
  const letters = opts.letras?.length ? opts.letras.map((l) => l.toLowerCase()) : LETTERS;
  for (const letter of letters) {
    const res = await fetch(`${PCDT_BASE}/${letter}`, { headers: { "user-agent": "lcc-ingest/1.0" } });
    if (!res.ok) continue;
    const html = await res.text();
    const re = new RegExp(`href="(https://www\\.gov\\.br/saude/pt-br/assuntos/pcdt/${letter}/([^"/]+))/view"[^>]*>([^<]*)<`, "g");
    for (const m of html.matchAll(re)) {
      const slug = m[2];
      if (opts.slugs?.length && !opts.slugs.includes(slug)) continue;
      if (!out.some((x) => x.slug === slug)) out.push({ slug, letter, url: `${m[1]}/@@download/file`, title: m[3].trim() || slug });
    }
  }
  return out;
}

const Regime = z.object({
  principio_ativo: z.string().describe("Nome do fármaco (DCB) como no texto"),
  populacao: z.string().describe("adulto, pediátrico, idoso, gestante... como no texto; 'geral' se não especificado"),
  via: z.string().describe("via de administração (oral, intramuscular...)"),
  dose_inicial: z.string().nullable(),
  titulacao: z.string().nullable(),
  dose_alvo: z.string().nullable(),
  dose_manutencao: z.string().nullable(),
  dose_maxima: z.string().nullable().describe("dose máxima com unidade e período, ex.: '200 mg/dia'"),
  intervalo: z.string().nullable(),
  duracao: z.string().nullable(),
  unidade: z.string().describe("unidade principal da dose, ex.: mg, mg/kg, UI"),
  ajuste_renal: z.string().nullable(),
  ajuste_hepatico: z.string().nullable(),
  ajuste_idoso: z.string().nullable(),
  ajuste_pediatrico: z.string().nullable(),
  gestacao_lactacao: z.string().nullable(),
  retirada: z.string().nullable(),
  trecho_literal: z.string().describe("Trecho copiado EXATAMENTE do texto que sustenta a posologia (uma ou duas frases)"),
});
const PcdtSchema = z.object({
  condicao: z.string().describe("Condição/doença coberta pelo protocolo"),
  cids: z.array(z.object({ codigo: z.string(), trecho_literal: z.string() })).describe("Códigos CID-10 listados no protocolo"),
  regimes: z.array(Regime),
});

function squash(s: string): string {
  return s.normalize("NFKC").replace(/[­]/g, "").replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
}

export interface PcdtResult { title: string; condicao: string; cids: string[]; regimes_aceitos: number; regimes_rejeitados: number; modelo: string; written: number }
export async function loadPcdt(env: Env, key: string, sourceVersionId: string, title: string): Promise<PcdtResult> {
  const raw = await getRaw(env, key);
  const text = await pdfText(new Uint8Array(await raw.arrayBuffer()));
  if (text.length < 2000) throw new Error(`PCDT ${title}: texto extraído muito curto (${text.length}) — PDF sem camada de texto`);
  const hay = squash(text);
  const r = await generateStructured(env, {
    schema: PcdtSchema,
    maxOutputTokens: 32000,
    system:
      "Você extrai dados estruturados de um Protocolo Clínico e Diretrizes Terapêuticas (PCDT) do Ministério da Saúde. " +
      "Liste os códigos CID-10 do protocolo e TODOS os esquemas posológicos de fármacos descritos (seção de tratamento/esquemas de administração). " +
      "Use somente o que está escrito. trecho_literal deve ser cópia exata de um trecho do texto. Campos ausentes = null.",
    prompt: `Protocolo: ${title}\n\n${text.slice(0, 450_000)}`,
  });
  const db = env.TERMINOLOGY;
  const method = `llm_assisted:${r.model}`;
  const stmts: D1PreparedStatement[] = [];

  const cids: { code: string; quote: string }[] = [];
  for (const c of r.value.cids) {
    const code = normalizeCid(c.codigo);
    const q = squash(c.trecho_literal ?? "");
    if (!(q && hay.includes(q)) && !hay.includes(code.toLowerCase())) continue;
    const ok = await first(db, "SELECT codigo FROM cid10 WHERE codigo = ?1", code);
    if (ok && !cids.some((x) => x.code === code)) cids.push({ code, quote: c.trecho_literal });
  }
  let accepted = 0;
  let rejected = 0;
  for (const g of r.value.regimes) {
    if (!g.trecho_literal || !hay.includes(squash(g.trecho_literal))) { rejected++; continue; }
    const nn = normalizeTerm(g.principio_ativo);
    if (!nn) { rejected++; continue; }
    const ingId = await stableId("ing", nn);
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO drug_ingredients (id, dcb_number, name, name_norm) VALUES (?1, (SELECT numero FROM dcb WHERE nome_norm = ?3 LIMIT 1), ?2, ?3)`,
    ).bind(ingId, g.principio_ativo.toLowerCase(), nn));
    const targets = cids.length ? cids : [{ code: null as string | null, quote: r.value.condicao }];
    for (const t of targets) {
      const ia = await assertionStatements(db, {
        key: `${sourceVersionId}|${nn}|${t.code ?? r.value.condicao}`, kind: "indication", method, sourceVersionId,
        locator: `PCDT ${title} — CIDs`, quote: t.quote,
      });
      stmts.push(...ia.stmts);
      const indId = await stableId("ind", ia.id);
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO drug_indications (id, assertion_id, ingredient_id, condition, cid_code, population, label_status, therapeutic_goal)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'guideline_supported', NULL)`,
      ).bind(indId, ia.id, ingId, r.value.condicao, t.code, g.populacao));
      const da = await assertionStatements(db, {
        key: `${indId}|${squash(g.trecho_literal).slice(0, 300)}|${g.populacao}|${g.via}`, kind: "dosing", method, sourceVersionId,
        locator: `PCDT ${title} — esquema de administração`, quote: g.trecho_literal,
      });
      stmts.push(...da.stmts);
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO drug_dosing_regimens (id, assertion_id, indication_id, population, route, dose_initial, dose_titration, dose_target, dose_maintenance, dose_max,
           interval, duration, unit, adj_renal, adj_hepatic, adj_elderly, adj_pediatric, adj_pregnancy_lactation, withdrawal, source_text)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`,
      ).bind(
        await stableId("dose", da.id), da.id, indId, g.populacao || "geral", g.via || "não especificada",
        g.dose_inicial, g.titulacao, g.dose_alvo, g.dose_manutencao, g.dose_maxima, g.intervalo, g.duracao, g.unidade || "não especificada",
        g.ajuste_renal, g.ajuste_hepatico, g.ajuste_idoso, g.ajuste_pediatrico, g.gestacao_lactacao, g.retirada, g.trecho_literal,
      ));
    }
    accepted++;
  }
  const written = await runBatches(db, stmts);
  return { title, condicao: r.value.condicao, cids: cids.map((c) => c.code), regimes_aceitos: accepted, regimes_rejeitados: rejected, modelo: r.model, written };
}

// ------------------------------------------------------------------ RENAME
export const RENAME_URL = "https://bvsms.saude.gov.br/bvs/publicacoes/relacao_nacional_medicamentos_2024_2ed.pdf";

export async function loadRename(env: Env, key: string, sourceVersionId: string): Promise<{ ingredientes_verificados: number; encontrados: number; written: number }> {
  const raw = await getRaw(env, key);
  const text = await pdfText(new Uint8Array(await raw.arrayBuffer()));
  const lines = text.split(/\r?\n/);
  const normLines = lines.map((l) => ` ${normalizeTerm(l)} `);
  const joined = normLines.join("\n");
  const offsets: number[] = [];
  { let o = 0; for (const l of normLines) { offsets.push(o); o += l.length + 1; } }
  const lineAt = (pos: number) => { let lo = 0, hi = offsets.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (offsets[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const db = env.TERMINOLOGY;
  const ings = await all<{ id: string; name_norm: string }>(db, "SELECT id, name_norm FROM drug_ingredients WHERE dcb_number IS NOT NULL AND length(name_norm) > 4");
  const stmts: D1PreparedStatement[] = [];
  let hits = 0;
  for (const ing of ings) {
    const needle = ` ${ing.name_norm} `;
    const pos = joined.indexOf(needle);
    if (pos < 0) continue;
    const idx = lineAt(pos);
    hits++;
    const quote = lines[idx].trim();
    const a = await assertionStatements(db, { key: `${sourceVersionId}|${ing.id}`, kind: "rename_listing", method: "parser:ms-rename-name-match", confidence: 0.9, sourceVersionId, locator: `RENAME, linha ${idx + 1}`, quote });
    stmts.push(...a.stmts);
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO drug_clinical_facts (id, assertion_id, ingredient_id, fact_type, content) VALUES (?1, ?2, ?3, 'rename_listing', ?4)`,
    ).bind(await stableId("fact", a.id), a.id, ing.id, `Consta na Relação Nacional de Medicamentos Essenciais (RENAME): "${quote.slice(0, 300)}"`));
  }
  const written = await runBatches(db, stmts);
  return { ingredientes_verificados: ings.length, encontrados: hits, written };
}
