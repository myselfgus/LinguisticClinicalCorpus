/**
 * Anvisa — Dados Abertos de Medicamentos (CSV oficial) → modelo de identidade e regulatório:
 * drug_products, drug_registrations, organizations, drug_organization_roles, drug_ingredients,
 * drug_ingredient_relations (sal → base quando a base está na DCB), drug_product_ingredients,
 * drug_aliases (nome comercial), drug_market_evidence (registro ativo).
 * Idempotente: ids determinísticos + INSERT OR IGNORE.
 */
import { normalizeTerm, stableId } from "../lib/core";
import { readCsvSlice } from "./readers";
import { getRaw, runBatches } from "./store";

export const MEDICAMENTOS_URL = "https://dados.anvisa.gov.br/dados/DADOS_ABERTOS_MEDICAMENTOS.csv";
export const MED_SLICE = 8000;

const SALT_PREFIX = /^(cloridrato|dicloridrato|bromidrato|maleato|hemifumarato|fumarato|succinato|hemissuccinato|tartarato|hemitartarato|mesilato|besilato|tosilato|sulfato|fosfato|acetato|citrato|oxalato|hiclato|valerato|propionato|dipropionato|lactato|gluconato|carbonato|nitrato|bitartarato|pamoato|estolato|estearato|palmitato|decanoato|enantato|cipionato|undecilato|benzoato|salicilato|aspartato|mesilato|cloreto|brometo|iodeto|furoato|axetil|camsilato|edisilato|napsilato|levomalato|malato) de /;
const SALT_SUFFIX = /\s(sodico|sodica|potassico|potassica|calcico|calcica|magnesico|magnesica|dissodico|dissodica|monoidratado|monoidratada|mono hidratado|mono hidratada|di hidratado|di hidratada|diidratado|diidratada|tri hidratado|tri hidratada|triidratado|triidratada|hemi hidratado|hemi hidratada|hemiidratado|sesqui hidratado|sesqui hidratada|anidro|anidra|cilexetila|medoxomila|trometamol|dimesilato|hidratado|hidratada|base)$/;

export function baseMoiety(nameNorm: string): string {
  let b = nameNorm.replace(SALT_PREFIX, "");
  for (let i = 0; i < 3; i++) b = b.replace(SALT_SUFFIX, "");
  return b.trim();
}

function regStatus(situacao: string, venc: string): "valid" | "expired" | "cancelled" {
  if (situacao === "Ativo") return "valid";
  const m = /^(\d{2})(\d{4})$/.exec(venc);
  if (m) {
    const exp = new Date(Number(m[2]), Number(m[1]), 0);
    if (exp.getTime() < Date.now()) return "expired";
  }
  return "cancelled";
}

function dateBr(d: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}
function monthYear(d: string): string | null {
  const m = /^(\d{2})(\d{4})$/.exec(d);
  return m ? `${m[2]}-${m[1]}` : null;
}

export async function loadMedicamentosSlice(env: Env, key: string, sourceVersionId: string, slice: number): Promise<{ read: number; written: number; done: boolean }> {
  const obj = await getRaw(env, key);
  const { header, rows, done } = await readCsvSlice(obj.body, { start: slice * MED_SLICE, count: MED_SLICE, encoding: "latin1" });
  const col = (name: string) => header.indexOf(name);
  const I = {
    tipo: col("TIPO_PRODUTO"), nome: col("NOME_PRODUTO"), dataFim: col("DATA_FINALIZACAO_PROCESSO"), cat: col("CATEGORIA_REGULATORIA"),
    reg: col("NUMERO_REGISTRO_PRODUTO"), venc: col("DATA_VENCIMENTO_REGISTRO"), proc: col("NUMERO_PROCESSO"), classe: col("CLASSE_TERAPEUTICA"),
    emp: col("EMPRESA_DETENTORA_REGISTRO"), sit: col("SITUACAO_REGISTRO"), pa: col("PRINCIPIO_ATIVO"),
  };
  if (Object.values(I).some((v) => v < 0)) throw new Error(`CSV Anvisa: cabeçalho inesperado: ${header.join(";")}`);
  const db = env.TERMINOLOGY;
  const stmts: D1PreparedStatement[] = [];
  const seenOrg = new Set<string>();
  const seenIng = new Set<string>();
  const today = new Date().toISOString().slice(0, 10);

  for (const r of rows) {
    const nome = (r[I.nome] ?? "").trim();
    if (!nome) continue;
    const reg = (r[I.reg] ?? "").trim();
    const empresa = (r[I.emp] ?? "").trim();
    const productId = await stableId("prod", reg || `${normalizeTerm(nome)}|${empresa}|${r[I.proc] ?? ""}`);
    const brandNorm = normalizeTerm(nome);
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO drug_products (id, brand_name, brand_norm, category) VALUES (?1, ?2, ?3, ?4)`,
    ).bind(productId, nome, brandNorm, r[I.cat] || null));
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO drug_aliases (id, product_id, surface_form, normalized_form, alias_type, source_version_id, review_status) VALUES (?1, ?2, ?3, ?4, 'brand', ?5, 'draft')`,
    ).bind(await stableId("al", productId, brandNorm), productId, nome, brandNorm, sourceVersionId));

    // Empresa detentora: "CNPJ - RAZÃO SOCIAL"
    if (empresa) {
      const m = /^(\d{14})\s*-\s*(.+)$/.exec(empresa);
      const cnpj = m?.[1] ?? null;
      const legal = (m?.[2] ?? empresa).trim();
      const orgId = await stableId("org", cnpj ?? normalizeTerm(legal));
      if (!seenOrg.has(orgId)) {
        seenOrg.add(orgId);
        stmts.push(db.prepare(`INSERT OR IGNORE INTO organizations (id, legal_name, name_norm, cnpj) VALUES (?1, ?2, ?3, ?4)`).bind(orgId, legal, normalizeTerm(legal), cnpj));
      }
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO drug_organization_roles (id, product_id, organization_id, role, source_version_id) VALUES (?1, ?2, ?3, 'registration_holder', ?4)`,
      ).bind(await stableId("role", productId, orgId), productId, orgId, sourceVersionId));
    }

    if (reg) {
      const status = regStatus(r[I.sit] ?? "", r[I.venc] ?? "");
      stmts.push(db.prepare(
        `INSERT OR REPLACE INTO drug_registrations (id, product_id, registration_no, regulatory_category, status, granted_at, expires_at, source_version_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(await stableId("reg", reg), productId, reg, r[I.cat] || null, status, dateBr(r[I.dataFim] ?? ""), monthYear(r[I.venc] ?? ""), sourceVersionId));
      if (status === "valid") {
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO drug_market_evidence (id, product_id, signal_type, observed_at, derived_status, confidence, source_version_id)
           VALUES (?1, ?2, 'active_registration', ?3, NULL, NULL, ?4)`,
        ).bind(await stableId("mev", productId, "active_registration", sourceVersionId), productId, today, sourceVersionId));
      }
    }

    // Princípios ativos: lista separada por vírgula.
    const pa = (r[I.pa] ?? "").trim();
    if (pa) {
      const parts = [...new Set(pa.split(/\s*,\s*/).map((p) => p.trim()).filter((p) => p.length > 1))];
      for (const p of parts) {
        const nn = normalizeTerm(p);
        if (!nn) continue;
        const ingId = await stableId("ing", nn);
        if (!seenIng.has(ingId)) {
          seenIng.add(ingId);
          const base = baseMoiety(nn);
          stmts.push(db.prepare(
            `INSERT OR IGNORE INTO drug_ingredients (id, dcb_number, name, name_norm, base_moiety, cas)
             VALUES (?1, (SELECT numero FROM dcb WHERE nome_norm = ?3 LIMIT 1), ?2, ?3, ?4, (SELECT cas FROM dcb WHERE nome_norm = ?3 LIMIT 1))`,
          ).bind(ingId, p, nn, base !== nn ? base : null));
          if (base !== nn) {
            const baseId = await stableId("ing", base);
            // Base criada só se existir na DCB (evita inventar substância).
            stmts.push(db.prepare(
              `INSERT OR IGNORE INTO drug_ingredients (id, dcb_number, name, name_norm, cas)
               SELECT ?1, numero, nome, nome_norm, cas FROM dcb WHERE nome_norm = ?2 LIMIT 1`,
            ).bind(baseId, base));
            stmts.push(db.prepare(
              `INSERT OR IGNORE INTO drug_ingredient_relations (id, ingredient_id, base_id, relation_kind, source_version_id)
               SELECT ?1, ?2, ?3, 'salt', ?4 WHERE EXISTS (SELECT 1 FROM drug_ingredients WHERE id = ?3)`,
            ).bind(await stableId("rel", ingId, baseId), ingId, baseId, sourceVersionId));
          }
        }
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO drug_product_ingredients (id, product_id, ingredient_id) VALUES (?1, ?2, ?3)`,
        ).bind(await stableId("pi", productId, ingId), productId, ingId));
      }
    }
  }
  const written = await runBatches(db, stmts);
  return { read: rows.length, written, done };
}
