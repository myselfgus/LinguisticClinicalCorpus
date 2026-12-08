/**
 * Identidade a partir das tabelas legadas (somente leitura): DCB → drug_ingredients;
 * conceitos (cid10, ingredientes) e léxico terminológico unificado + FTS.
 */
import { all, normalizeTerm, stableId } from "../lib/core";
import { baseMoiety } from "./medicamentos";
import { runBatches } from "./store";

const DCB_PAGE = 3000;

/** DCB → drug_ingredients, paginado por rowid. */
export async function loadDcbPage(env: Env, page: number): Promise<{ read: number; written: number; done: boolean }> {
  const db = env.TERMINOLOGY;
  const rows = await all<{ numero: string | null; nome: string; nome_norm: string; cas: string | null; situacao: string | null }>(
    db, "SELECT numero, nome, nome_norm, cas, situacao FROM dcb ORDER BY rowid LIMIT ?1 OFFSET ?2", DCB_PAGE, page * DCB_PAGE,
  );
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const nn = r.nome_norm || normalizeTerm(r.nome);
    const id = await stableId("ing", nn);
    const base = baseMoiety(nn);
    const status = r.situacao && /exclu|cancel|inativ/i.test(r.situacao) ? "historical" : "active";
    stmts.push(db.prepare(
      `INSERT INTO drug_ingredients (id, dcb_number, name, name_norm, base_moiety, cas, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET dcb_number = coalesce(drug_ingredients.dcb_number, excluded.dcb_number), cas = coalesce(drug_ingredients.cas, excluded.cas)`,
    ).bind(id, r.numero, r.nome, nn, base !== nn ? base : null, r.cas, status));
  }
  const written = await runBatches(db, stmts);
  return { read: rows.length, written, done: rows.length < DCB_PAGE };
}

/** Conceitos e léxico (SQL no servidor). */
export async function buildLexicon(env: Env): Promise<Record<string, number>> {
  const db = env.TERMINOLOGY;
  const steps: [string, string][] = [
    ["concepts_cid", `INSERT OR IGNORE INTO concepts (id, concept_type, cid_code, display_name) SELECT 'cpt_cid_' || codigo, 'diagnosis', codigo, descricao FROM cid10`],
    ["concepts_ing", `INSERT OR IGNORE INTO concepts (id, concept_type, ingredient_id, display_name) SELECT 'cpt_' || id, 'ingredient', id, name FROM drug_ingredients`],
    ["lex_cid", `INSERT OR IGNORE INTO terminology_lexicon (id, concept_id, surface_form, normalized_form, concept_type, source_kind, review_status)
                 SELECT 'lex_cid_' || codigo, 'cpt_cid_' || codigo, descricao, descricao_norm, 'diagnosis', 'cid10', 'draft' FROM cid10`],
    ["lex_ing", `INSERT OR IGNORE INTO terminology_lexicon (id, concept_id, surface_form, normalized_form, concept_type, source_kind, review_status)
                 SELECT 'lex_' || id, 'cpt_' || id, name, name_norm, 'ingredient', CASE WHEN dcb_number IS NOT NULL THEN 'dcb' ELSE 'anvisa' END, 'draft' FROM drug_ingredients`],
    ["lex_ambiguity", `UPDATE terminology_lexicon SET ambiguity_count = (SELECT count(DISTINCT l2.concept_id) FROM terminology_lexicon l2 WHERE l2.normalized_form = terminology_lexicon.normalized_form)`],
    ["fts_reset", `INSERT INTO terminology_fts (terminology_fts) VALUES ('delete-all')`],
    ["fts_fill", `INSERT INTO terminology_fts (concept_id, concept_type, surface_form, normalized_form) SELECT concept_id, concept_type, surface_form, normalized_form FROM terminology_lexicon`],
  ];
  const out: Record<string, number> = {};
  for (const [name, sql] of steps) {
    const r = await db.prepare(sql).run();
    out[name] = r.meta?.changes ?? 0;
  }
  return out;
}
