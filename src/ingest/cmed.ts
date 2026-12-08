/**
 * CMED — Lista de preços PMC (XLSX oficial da Anvisa) → apresentações e evidência de mercado:
 * drug_presentations (apresentação, concentração, forma, EAN), drug_market_evidence (seen_in_cmed).
 * O registro de 13 dígitos da CMED = registro do produto (9) + apresentação (4).
 */
import { normalizeTerm, stableId } from "../lib/core";
import { largestSheet, readSharedStrings, readSheetRows, zipEntries } from "./readers";
import { getRaw, runBatches } from "./store";

export const CMED_PAGE = "https://www.gov.br/anvisa/pt-br/assuntos/medicamentos/cmed/precos";
export const CMED_SLICE = 9000;

const FORMS: [RegExp, string][] = [
  [/\bCOM(\s+REV)?\b/, "comprimido"], [/\bCAP\b/, "cápsula"], [/\bDRG\b/, "drágea"], [/\bXPE\b/, "xarope"],
  [/\bSOL\s+(OR|ORAL)\b/, "solução oral"], [/\bSOL\s+INJ\b/, "solução injetável"], [/\bSOL\b/, "solução"],
  [/\bSUS\b|\bSUSP\b/, "suspensão"], [/\bCREM\b/, "creme"], [/\bPOM\b/, "pomada"], [/\bGEL\b/, "gel"],
  [/\bINJ\b/, "injetável"], [/\bPO\b/, "pó"], [/\bGTS?\b/, "gotas"], [/\bSUP\b/, "supositório"],
  [/\bAER\b|\bSPR\b/, "aerossol/spray"], [/\bADES\b/, "adesivo"], [/\bLOC\b/, "loção"], [/\bEMU\b/, "emulsão"],
];
const ROUTES: [RegExp, string][] = [[/\bINJ\b|\bIV\b|\bIM\b|\bSC\b/, "parenteral"], [/\bOR\b|\bORAL\b|\bCOM\b|\bCAP\b|\bXPE\b|\bDRG\b/, "oral"], [/\bDERM\b|\bTOP\b|\bCREM\b|\bPOM\b/, "tópica"], [/\bOFT\b/, "oftálmica"], [/\bNAS\b/, "nasal"], [/\bRET\b|\bSUP\b/, "retal"], [/\bVAG\b/, "vaginal"], [/\bINAL\b/, "inalatória"]];

export function parseApresentacao(a: string): { strength: string | null; dose_form: string | null; route: string | null; release_kind: string | null } {
  const up = a.toUpperCase();
  const s = /^([\d.,]+\s*(?:MG|MCG|G|UI|ML|%|MEQ)(?:\s*\/\s*[\d.,]*\s*(?:ML|G|DOSE|L))?(?:\s*\+\s*[\d.,]+\s*(?:MG|MCG|G|UI|ML|%)(?:\s*\/\s*[\d.,]*\s*(?:ML|G|DOSE))?)*)/.exec(up);
  const form = FORMS.find(([re]) => re.test(up))?.[1] ?? null;
  const route = ROUTES.find(([re]) => re.test(up))?.[1] ?? null;
  const release = /\bLIB\s+(PROL|RETARD|CONTR|ESTEND)|\bLP\b|\bXR\b|\bCR\b|\bRETARD\b/.test(up) ? "prolonged" : /\bLIB\s+IMED\b/.test(up) ? "immediate" : null;
  return { strength: s ? s[1].replace(/\s+/g, " ").trim() : null, dose_form: form, route, release_kind: release };
}

/** Descobre o XLSX PMC mais recente na página oficial. */
export async function discoverCmedPmc(): Promise<string> {
  const res = await fetch(CMED_PAGE, { headers: { "user-agent": "lcc-ingest/1.0" } });
  if (!res.ok) throw new Error(`página CMED respondeu ${res.status}`);
  const html = await res.text();
  const links = [...html.matchAll(/href="([^"]*lista_pmc[^"]*\.xlsx[^"]*)"/gi)].map((m) => m[1]);
  if (!links.length) throw new Error("link da lista PMC não encontrado na página CMED");
  const dated = links.map((h) => ({ h, d: /(\d{8})/.exec(h)?.[1] ?? "0" })).sort((a, b) => b.d.localeCompare(a.d));
  const href = dated[0].h.includes("@@download") ? dated[0].h : `${dated[0].h.replace(/\/$/, "")}/@@download/file`;
  return href.startsWith("http") ? href : `https://www.gov.br${href}`;
}

export async function loadCmedSlice(env: Env, key: string, sourceVersionId: string, slice: number): Promise<{ read: number; written: number; done: boolean }> {
  const raw = await getRaw(env, key);
  const buf = new Uint8Array(await raw.arrayBuffer());
  const strings = await readSharedStrings(buf, zipEntries(buf));
  const sheet = largestSheet(buf);
  const head = await readSheetRows(buf, sheet, strings, { start: 0, count: 80 });
  const hIdx = head.rows.findIndex((r) => normalizeTerm(r[0] ?? "") === "substancia");
  if (hIdx < 0) throw new Error("CMED: cabeçalho SUBSTÂNCIA não encontrado");
  const H = head.rows[hIdx].map((h) => normalizeTerm(h ?? ""));
  const c = (name: string) => H.indexOf(name);
  const I = { subst: c("substancia"), cnpj: c("cnpj"), lab: c("laboratorio"), ggrem: c("codigo ggrem"), reg: c("registro"), ean: c("ean 1"), prod: c("produto"), apres: c("apresentacao"), classe: c("classe terapeutica"), tipo: c("tipo de produto status do produto"), hosp: c("restricao hospitalar"), tarja: c("tarja") };
  const comCol = H.findIndex((h) => h.startsWith("comercializacao"));
  if (I.reg < 0 || I.apres < 0) throw new Error(`CMED: colunas esperadas ausentes: ${H.join("|")}`);

  const start = hIdx + 1 + slice * CMED_SLICE;
  const { rows, done } = await readSheetRows(buf, sheet, strings, { start, count: CMED_SLICE });
  const db = env.TERMINOLOGY;
  const stmts: D1PreparedStatement[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const r of rows) {
    const reg13 = (r[I.reg] ?? "").replace(/\D/g, "");
    const apres = (r[I.apres] ?? "").trim();
    if (!reg13 || !apres) continue;
    const reg9 = reg13.slice(0, 9);
    const productId = await stableId("prod", reg9);
    const brand = (r[I.prod] ?? "").trim() || apres;
    stmts.push(db.prepare(`INSERT OR IGNORE INTO drug_products (id, brand_name, brand_norm, category) VALUES (?1, ?2, ?3, ?4)`).bind(productId, brand, normalizeTerm(brand), r[I.tipo] || null));
    const p = parseApresentacao(apres);
    const presId = await stableId("pres", reg13);
    const ean = (r[I.ean] ?? "").replace(/\D/g, "") || null;
    stmts.push(db.prepare(
      `INSERT INTO drug_presentations (id, product_id, strength, dose_form, release_kind, route, package_desc, ean_gtin, valid_from)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET package_desc = excluded.package_desc, ean_gtin = coalesce(excluded.ean_gtin, drug_presentations.ean_gtin)`,
    ).bind(presId, productId, p.strength, p.dose_form, p.release_kind, p.route, apres, ean, today));
    const comercializado = comCol >= 0 ? normalizeTerm(r[comCol] ?? "") : "";
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO drug_market_evidence (id, product_id, presentation_id, signal_type, observed_at, derived_status, source_version_id)
       VALUES (?1, ?2, ?3, 'seen_in_cmed', ?4, ?5, ?6)`,
    ).bind(await stableId("mev", presId, "seen_in_cmed", sourceVersionId), productId, presId, today, comercializado === "sim" ? "likely_marketed" : "unknown", sourceVersionId));
    // Substâncias da CMED (separadas por ';') ligadas ao produto quando o produto não veio do CSV.
    for (const s of (r[I.subst] ?? "").split(/\s*;\s*/).map((x) => x.trim()).filter(Boolean)) {
      const nn = normalizeTerm(s);
      const ingId = await stableId("ing", nn);
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO drug_ingredients (id, dcb_number, name, name_norm) VALUES (?1, (SELECT numero FROM dcb WHERE nome_norm = ?3 LIMIT 1), ?2, ?3)`,
      ).bind(ingId, s.toLowerCase(), nn));
      stmts.push(db.prepare(`INSERT OR IGNORE INTO drug_product_ingredients (id, product_id, ingredient_id) VALUES (?1, ?2, ?3)`).bind(await stableId("pi", productId, ingId), productId, ingId));
    }
  }
  const written = await runBatches(db, stmts);
  return { read: rows.length, written, done };
}
