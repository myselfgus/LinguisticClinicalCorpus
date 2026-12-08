/**
 * Anexo I da Portaria SVS/MS nº 344/1998 (listas de controle especial), na versão consolidada
 * publicada pela RDC Anvisa vigente (PDF oficial) → parser determinístico, sem LLM:
 * controlled_lists, controlled_list_versions, substance_classifications, controlled_substance_rules,
 * classification_adendums (texto literal), prescription_types/prescription_rules (tipo de receita do cabeçalho da lista),
 * com asserção + trecho literal para cada regra e adendo.
 */
import { extractText, getDocumentProxy } from "unpdf";
import { normalizeTerm, stableId } from "../lib/core";
import { assertionStatements, getRaw, runBatches } from "./store";

export const CONTROLADOS_PAGE = "https://www.gov.br/anvisa/pt-br/assuntos/medicamentos/controlados";
export const CONTROLADOS_FALLBACK = "https://www.gov.br/anvisa/pt-br/assuntos/medicamentos/controlados/RDC9992025.pdf/@@display-file/file";

export interface ParsedList {
  code: string;
  title: string;
  hint: string | null;
  items: string[];
  adendos: { n: string; text: string }[];
}

const MONTHS: Record<string, string> = { janeiro: "01", fevereiro: "02", marco: "03", abril: "04", maio: "05", junho: "06", julho: "07", agosto: "08", setembro: "09", outubro: "10", novembro: "11", dezembro: "12" };

export function parseActHeader(text: string): { number: string | null; date: string | null } {
  const m = /RESOLU[ÇC][ÃA]O DA DIRETORIA COLEGIADA[^\n]*?N[ºo°]\s*([\d.]+),?\s*DE\s+(\d{1,2})\s+DE\s+([A-ZÇÃÉ]+)\s+DE\s+(\d{4})/i.exec(text);
  if (!m) return { number: null, date: null };
  const month = MONTHS[normalizeTerm(m[3])];
  return { number: m[1].replace(/\./g, ""), date: month ? `${m[4]}-${month}-${m[2].padStart(2, "0")}` : null };
}

export function parseAnexoI(text: string): ParsedList[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\d{2}\/\d{2}\/\d{4}[ ,]/.test(l) && !/^Página \d+ de \d+/.test(l) && !/^https?:\/\//.test(l));
  const start = lines.findIndex((l) => /^LISTAS DA PORTARIA SVS\/MS N/i.test(l));
  const body = start >= 0 ? lines.slice(start + 1) : lines;
  const lists: ParsedList[] = [];
  let cur: ParsedList | null = null;
  let mode: "items" | "adendo" = "items";
  for (let i = 0; i < body.length; i++) {
    const l = body[i];
    const head = /^LISTA\s*-\s*([A-Z]\d?)$/.exec(l) ?? /^LISTA\s+([A-Z]\d)\s*-\s*(.+)$/.exec(l);
    if (head) {
      const code = head[1];
      const title = head[2] ?? body[i + 1] ?? "";
      cur = { code, title, hint: null, items: [], adendos: [] };
      lists.push(cur);
      mode = "items";
      if (!head[2]) i++; // linha de título consumida
      const hint = /^\((Sujeit[ao]s? [àa].+)\)$/.exec(body[i + 1] ?? "");
      if (hint) { cur.hint = hint[1]; i++; }
      continue;
    }
    if (!cur) continue;
    if (/^ADENDO:?$/i.test(l)) { mode = "adendo"; continue; }
    if (mode === "items") {
      const it = /^(\d+)\.\s+(.+)$/.exec(l);
      const sub = /^([a-z])\)\s*(.*)$/.exec(l);
      if (it) cur.items.push(it[2].trim());
      else if (sub && cur.items.length) { mode = "adendo"; cur.adendos.push({ n: sub[1], text: sub[2] }); } // classes estruturais etc.
      else if (sub) continue; // subtítulo antes dos itens (ex.: "a) SUBSTÂNCIAS")
      else if (cur.items.length && cur.items[cur.items.length - 1].length < 160) cur.items[cur.items.length - 1] += ` ${l}`; // nome quebrado em duas linhas
    } else {
      const ad = /^(\d+)\)\s*(.*)$/.exec(l);
      if (ad) cur.adendos.push({ n: ad[1], text: ad[2] });
      else if (cur.adendos.length) cur.adendos[cur.adendos.length - 1].text += ` ${l}`;
    }
  }
  // A lista F é um agrupador (F1..F4); remove se vazia.
  return lists.filter((x) => x.items.length || x.adendos.length);
}

const TYPE_FROM_HINT: [RegExp, string][] = [
  [/Notifica[çc][ãa]o de Receita "?A"?/i, "NA"],
  [/Notifica[çc][ãa]o de Receita "?B2"?/i, "NB2"],
  [/Notifica[çc][ãa]o de Receita "?B"?/i, "NB"],
  [/Notifica[çc][ãa]o de Receita Especial/i, "NRE"],
  [/Receita de Controle Especial em duas vias/i, "RCE"],
  [/Receita M[ée]dica sem Reten[çc][ãa]o/i, "RSR"],
  [/Minist[ée]rio da Justi[çc]a/i, "MJSP"],
];
export function typeFromHint(hint: string | null): string | null {
  if (!hint) return null;
  for (const [re, code] of TYPE_FROM_HINT) if (re.test(hint)) return code;
  return null;
}

/** Nome da substância no item → forma normalizada para casar com a DCB ("Etilanfetamina (N-etilanfetamina)" → "etilanfetamina"). */
function substanceNames(item: string): string[] {
  const names: string[] = [];
  for (const part of item.split(/\s+ou\s+|;\s*/i)) {
    const main = part.replace(/\s*\([^)]*\)\s*/g, " ").trim();
    names.push(main, ...main.split(/\s*\/\s*/));
    for (const m of part.matchAll(/\(([^)]+)\)/g)) if (/^[\p{L}\s-]+$/u.test(m[1])) names.push(m[1]);
  }
  return [...new Set(names.map(normalizeTerm).filter((n) => n.length > 2))];
}

export async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return text as string;
}

/** Descobre o PDF consolidado mais recente na página oficial de controlados. */
export async function discoverLatestRdc(): Promise<string> {
  try {
    const res = await fetch(CONTROLADOS_PAGE, { headers: { "user-agent": "lcc-ingest/1.0" } });
    if (!res.ok) return CONTROLADOS_FALLBACK;
    const html = await res.text();
    const links = [...html.matchAll(/href="([^"]*RDC(\d{3,4})(\d{4})\.pdf\/@@display-file\/file)"/g)].map((m) => ({ href: m[1], n: Number(m[2]), y: Number(m[3]) }));
    links.sort((a, b) => b.y - a.y || b.n - a.n);
    if (!links.length) return CONTROLADOS_FALLBACK;
    const href = links[0].href;
    return href.startsWith("http") ? href : `https://www.gov.br${href}`;
  } catch {
    return CONTROLADOS_FALLBACK;
  }
}

export async function loadControlados(env: Env, key: string, sourceVersionId: string): Promise<{ read: number; written: number; lists: Record<string, number>; act: string | null }> {
  const raw = await getRaw(env, key);
  const text = await pdfText(new Uint8Array(await raw.arrayBuffer()));
  const act = parseActHeader(text);
  const lists = parseAnexoI(text);
  if (lists.length < 10) throw new Error(`Anexo I: só ${lists.length} listas reconhecidas — formato inesperado`);
  const db = env.TERMINOLOGY;
  const validFrom = act.date;
  const normRef = `Portaria SVS/MS nº 344/1998, Anexo I — atualização pela RDC Anvisa nº ${act.number ?? "?"}${act.date ? ` de ${act.date}` : ""}`;
  await db.prepare(`UPDATE source_versions SET act_ref = ?2, published_at = coalesce(published_at, ?3) WHERE id = ?1`).bind(sourceVersionId, `RDC nº ${act.number}`, act.date).run();

  const stmts: D1PreparedStatement[] = [];
  const counts: Record<string, number> = {};
  for (const L of lists) {
    const listId = await stableId("cl", L.code);
    const typeCode = typeFromHint(L.hint);
    counts[L.code] = L.items.length;
    stmts.push(db.prepare(`INSERT INTO controlled_lists (id, code, name, is_historical) VALUES (?1, ?2, ?3, 0) ON CONFLICT(code) DO UPDATE SET name = excluded.name`).bind(listId, L.code, L.title));
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO controlled_list_versions (id, controlled_list_id, nominal_count, status, source_version_id, valid_from) VALUES (?1, ?2, ?3, 'in_force', ?4, ?5)`,
    ).bind(await stableId("clv", L.code, sourceVersionId), listId, L.items.length, sourceVersionId, validFrom));

    let typeId: string | null = null;
    if (typeCode && L.hint) {
      typeId = await stableId("pt", typeCode);
      stmts.push(db.prepare(`INSERT OR IGNORE INTO prescription_types (id, code, name, description) VALUES (?1, ?2, ?3, ?4)`).bind(typeId, typeCode, L.hint.replace(/^Sujeit[ao]s? [àa]\s*/i, ""), `Conforme cabeçalho da Lista ${L.code} do Anexo I da Portaria 344/98`));
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO prescription_type_versions (id, prescription_type_id, source_version_id, valid_from) VALUES (?1, ?2, ?3, ?4)`,
      ).bind(await stableId("ptv", typeCode, sourceVersionId), typeId, sourceVersionId, validFrom));
      const a = await assertionStatements(db, {
        key: `${L.code}|${sourceVersionId}`, kind: "prescription_rule", method: "parser:anvisa-portaria344-anexo1",
        confidence: 1, sourceVersionId, locator: `Anexo I, Lista ${L.code} (cabeçalho)`, quote: `LISTA - ${L.code} ${L.title} (${L.hint})`, validFrom,
      });
      stmts.push(...a.stmts);
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO prescription_rules (id, prescription_type_id, controlled_list_id, jurisdiction_code, specificity_rank, patient_kind, channel, assertion_id)
         VALUES (?1, ?2, ?3, 'BR', 4, 'human', 'both', ?4)`,
      ).bind(await stableId("pr", L.code, sourceVersionId), typeId, listId, a.id));
    }

    const scope = /^F/.test(L.code) ? "uso proscrito no Brasil" : L.code === "E" ? "planta/fungo proscrito" : null;
    const itemIngredients: { id: string; names: string[] }[] = [];
    for (const item of L.items) {
      const names = substanceNames(item);
      if (!names.length) continue;
      const nn = names[0];
      const ingId = await stableId("ing", nn);
      itemIngredients.push({ id: ingId, names });
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO drug_ingredients (id, dcb_number, name, name_norm, cas)
         VALUES (?1, (SELECT numero FROM dcb WHERE nome_norm = ?3 LIMIT 1), ?2, ?3, (SELECT cas FROM dcb WHERE nome_norm = ?3 LIMIT 1))`,
      ).bind(ingId, item, nn));
      for (const alt of names.slice(1)) {
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO drug_aliases (id, ingredient_id, surface_form, normalized_form, alias_type, source_version_id, review_status) VALUES (?1, ?2, ?3, ?4, 'historical', ?5, 'draft')`,
        ).bind(await stableId("al", ingId, alt), ingId, item, alt, sourceVersionId));
      }
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO substance_classifications (id, ingredient_id, controlled_list_id, scope_note, source_version_id, valid_from) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(await stableId("sc", ingId, L.code, sourceVersionId), ingId, listId, scope, sourceVersionId, validFrom));
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO controlled_substance_rules (id, ingredient_id, list_code, prescription_type_hint, restriction_note, norm_ref, source_version_id, valid_from)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(await stableId("csr", ingId, L.code, sourceVersionId), ingId, L.code, L.hint, scope, normRef, sourceVersionId, validFrom));
    }

    for (const ad of L.adendos) {
      const text = ad.text.trim();
      if (!text || /^\(Exclu[íi]do\)$/i.test(text)) continue;
      const a = await assertionStatements(db, {
        key: `${L.code}|adendo|${ad.n}|${sourceVersionId}`, kind: "list_adendum", method: "parser:anvisa-portaria344-anexo1",
        confidence: 1, sourceVersionId, locator: `Anexo I, Lista ${L.code}, adendo ${ad.n}`, quote: text, validFrom,
      });
      stmts.push(...a.stmts);
      const tn = normalizeTerm(text);
      const targets = itemIngredients.filter((ing) => ing.names.some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(tn)));
      for (const t of targets) {
        const scId = await stableId("sc", t.id, L.code, sourceVersionId);
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO classification_adendums (id, classification_id, effect, raw_expression, source_version_id, valid_from) VALUES (?1, ?2, 'see_raw_expression', ?3, ?4, ?5)`,
        ).bind(await stableId("cad", scId, ad.n), scId, `Adendo ${ad.n}: ${text}`.slice(0, 4000), sourceVersionId, validFrom));
      }
    }
  }
  const written = await runBatches(db, stmts);
  return { read: lists.reduce((a, l) => a + l.items.length, 0), written, lists: counts, act: act.number };
}
