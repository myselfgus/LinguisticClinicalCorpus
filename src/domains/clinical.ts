/**
 * Consultas sobre a D1 clinical-terminology (binding TERMINOLOGY):
 * - camada legada (cid10, dcb, medicamentos) — somente leitura;
 * - modelo expandido do apothecary (0001–0007): identidade, regulatório, conteúdo, prescrição, léxico.
 * Toda resposta é um Envelope com veredito. Conteúdo vindo de asserções não publicadas
 * (review_status != 'published') volta com veredito `manual_review_required` e com a evidência literal.
 */
import {
  all, ambiguous, clampLimit, escapeLike, first, guard, hasTable, list, normalizeCid, normalizeTerm, notFound, resolved,
  type Envelope,
} from "../lib/core";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------- evidência
export async function evidenceFor(db: D1Database, assertionIds: string[]): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {};
  if (!assertionIds.length || !(await hasTable(db, "assertion_evidence"))) return out;
  const ids = [...new Set(assertionIds)].slice(0, 90);
  const rows = await all(
    db,
    `SELECT ae.assertion_id, ae.locator, ae.quote, ae.weight,
            sv.id AS source_version_id, sv.act_ref, sv.published_at, sv.effective_at, sv.captured_at, sv.content_hash, sv.raw_object_key,
            sd.org, sd.kind, sd.title, sd.canonical_url, sd.identifier
       FROM assertion_evidence ae
       JOIN source_versions sv ON sv.id = ae.source_version_id
       JOIN source_documents sd ON sd.id = sv.source_document_id
      WHERE ae.assertion_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`,
    ...ids,
  );
  for (const r of rows) (out[String(r.assertion_id)] ??= []).push(r);
  return out;
}

/** Junta evidência e status às linhas que têm assertion_id; decide o veredito. */
async function withAssertions(db: D1Database, rows: Row[]): Promise<{ rows: Row[]; allPublished: boolean }> {
  const ids = rows.map((r) => String(r.assertion_id ?? "")).filter(Boolean);
  const ev = await evidenceFor(db, ids);
  let allPublished = rows.length > 0;
  const out = rows.map((r) => {
    if (r.review_status !== "published") allPublished = false;
    return { ...r, evidence: ev[String(r.assertion_id)] ?? [] };
  });
  return { rows: out, allPublished };
}

function contentEnvelope(domain: string, query: unknown, rows: Row[], allPublished: boolean, what: string): Envelope<Row> {
  if (!rows.length) return notFound(domain, query, `Nenhum registro de ${what} na base para esta consulta.`) as Envelope<Row>;
  if (allPublished) return list(domain, query, rows, { coverage: "release publicado vigente" });
  return {
    verdict: "manual_review_required",
    domain,
    query,
    results: rows,
    reason: `Registros de ${what} extraídos de fonte oficial com trecho literal, ainda sem revisão publicada (review_status draft/reviewed).`,
    coverage: "asserções não publicadas",
  };
}

// ---------------------------------------------------------------- CID-10
export async function cidCheck(env: Env, input: { code: string }): Promise<Envelope<Row>> {
  return guard("cid10", input, async () => {
    if (!input?.code || typeof input.code !== "string") throw new TypeError("code obrigatório");
    const code = normalizeCid(input.code);
    if (!/^[A-Z]\d{2}(\.\d{1,2})?$/.test(code)) return notFound("cid10", input, "Formato de código CID-10 inválido.") as Envelope<Row>;
    const db = env.TERMINOLOGY;
    const row = await first(db, "SELECT codigo, descricao, categoria, eh_categoria FROM cid10 WHERE codigo = ?1", code);
    if (row) {
      const parent = row.categoria && row.categoria !== row.codigo
        ? await first(db, "SELECT codigo, descricao FROM cid10 WHERE codigo = ?1", row.categoria) : null;
      const children = row.eh_categoria
        ? await all(db, "SELECT codigo, descricao FROM cid10 WHERE categoria = ?1 AND codigo <> ?1 ORDER BY codigo LIMIT 50", code) : [];
      return resolved("cid10", input, { ...row, categoria_pai: parent, subcategorias: children }, {
        provenance: { database: "clinical-terminology", table: "cid10" },
      });
    }
    const near = await all(db, "SELECT codigo, descricao FROM cid10 WHERE codigo LIKE ?1 ESCAPE '\\' ORDER BY codigo LIMIT 10", escapeLike(code.slice(0, 3)));
    return near.length
      ? ambiguous("cid10", input, near, `Código ${code} não existe; há códigos na mesma categoria.`)
      : (notFound("cid10", input, `Código ${code} não existe na CID-10 da base.`) as Envelope<Row>);
  });
}

export async function cidSearch(env: Env, input: { query: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("cid10", input, async () => {
    const q = normalizeTerm(String(input?.query ?? ""));
    if (!q) throw new TypeError("query obrigatória");
    const limit = clampLimit(input.limit, 10, 50);
    const db = env.TERMINOLOGY;
    const exact = await all(db, "SELECT codigo, descricao, categoria, eh_categoria FROM cid10 WHERE descricao_norm = ?1 LIMIT ?2", q, limit);
    if (exact.length) return list("cid10", input, exact, { coverage: "exato normalizado" });
    const words = q.split(" ").filter((w) => w.length > 2).slice(0, 6);
    if (!words.length) return notFound("cid10", input) as Envelope<Row>;
    const where = words.map((_, i) => `descricao_norm LIKE ?${i + 1} ESCAPE '\\'`).join(" AND ");
    const rows = await all(
      db,
      `SELECT codigo, descricao, categoria, eh_categoria FROM cid10 WHERE ${where} ORDER BY eh_categoria DESC, length(descricao) LIMIT ?${words.length + 1}`,
      ...words.map((w) => `%${w.replaceAll("%", "").replaceAll("_", "")}%`),
      limit,
    );
    return list("cid10", input, rows, { coverage: "todas as palavras" });
  });
}

// ---------------------------------------------------------------- medicamentos
export async function medicamentoCheck(env: Env, input: { nome: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("medicamento", input, async () => {
    const q = normalizeTerm(String(input?.nome ?? ""));
    if (!q) throw new TypeError("nome obrigatório");
    const db = env.TERMINOLOGY;
    const limit = clampLimit(input.limit, 20, 100);
    const rows = await all(
      db,
      `SELECT registro, nome_produto, principio_ativo, empresa, situacao, classe_terapeutica, data_registro
         FROM medicamentos WHERE nome_norm = ?1 ORDER BY situacao, nome_produto LIMIT ?2`,
      q, limit,
    );
    const expanded = (await hasTable(db, "drug_products"))
      ? await all(
          db,
          `SELECT p.id AS product_id, p.brand_name, p.category,
                  (SELECT group_concat(i.name, ' + ') FROM drug_product_ingredients pi JOIN drug_ingredients i ON i.id = pi.ingredient_id WHERE pi.product_id = p.id) AS ingredientes,
                  (SELECT json_group_array(json_object('registro', r.registration_no, 'status', r.status, 'categoria', r.regulatory_category, 'vence', r.expires_at)) FROM drug_registrations r WHERE r.product_id = p.id) AS registros
             FROM drug_products p WHERE p.brand_norm = ?1 LIMIT 20`,
          q,
        )
      : [];
    if (rows.length || expanded.length) {
      const principios = [...new Set(rows.map((r) => String(r.principio_ativo ?? "")).filter(Boolean))];
      return resolved("medicamento", input, {
        nome: input.nome,
        registros_anvisa: rows,
        produtos: expanded.map((p) => ({ ...p, registros: safeJson(p.registros) })),
        principios_ativos: principios,
        ativos: rows.filter((r) => String(r.situacao) === "Ativo").length,
      }, { provenance: { database: "clinical-terminology", tables: ["medicamentos", "drug_products", "drug_registrations"] } });
    }
    const cands = await all(
      db,
      `SELECT DISTINCT nome_produto, principio_ativo, situacao FROM medicamentos WHERE nome_norm LIKE ?1 ESCAPE '\\' LIMIT 15`,
      escapeLike(q),
    );
    return cands.length
      ? ambiguous("medicamento", input, cands, "Nome exato não encontrado; há produtos com esse prefixo.")
      : (notFound("medicamento", input, "Nenhum medicamento com esse nome na base Anvisa.") as Envelope<Row>);
  });
}

export async function medicamentoSearch(env: Env, input: { query: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("medicamento", input, async () => {
    const q = normalizeTerm(String(input?.query ?? ""));
    if (!q) throw new TypeError("query obrigatória");
    const limit = clampLimit(input.limit, 20, 100);
    const rows = await all(
      env.TERMINOLOGY,
      `SELECT nome_produto, principio_ativo, count(*) AS registros,
              sum(CASE WHEN situacao = 'Ativo' THEN 1 ELSE 0 END) AS ativos
         FROM medicamentos WHERE nome_norm LIKE ?1 ESCAPE '\\' OR principio_norm LIKE ?1 ESCAPE '\\'
        GROUP BY nome_produto, principio_ativo ORDER BY ativos DESC, registros DESC LIMIT ?2`,
      escapeLike(q), limit,
    );
    return list("medicamento", input, rows);
  });
}

// ---------------------------------------------------------------- princípio ativo
export async function principioAtivo(env: Env, input: { nome: string }): Promise<Envelope<Row>> {
  return guard("principio_ativo", input, async () => {
    const q = normalizeTerm(String(input?.nome ?? ""));
    if (!q) throw new TypeError("nome obrigatório");
    const db = env.TERMINOLOGY;
    const dcb = await all(db, "SELECT numero, nome, cas, situacao FROM dcb WHERE nome_norm = ?1 LIMIT 10", q);
    const ing = (await hasTable(db, "drug_ingredients"))
      ? await all(db, "SELECT id, dcb_number, name, base_moiety, cas, inn, atc, status FROM drug_ingredients WHERE name_norm = ?1 LIMIT 10", q)
      : [];
    const alias = ing.length || !(await hasTable(db, "drug_aliases")) ? [] : await all(
      db,
      `SELECT a.surface_form, a.alias_type, i.id, i.name, i.dcb_number FROM drug_aliases a JOIN drug_ingredients i ON i.id = a.ingredient_id
        WHERE a.normalized_form = ?1 LIMIT 10`, q,
    );
    const produtos = await all(
      db,
      `SELECT nome_produto, count(*) AS registros, sum(CASE WHEN situacao = 'Ativo' THEN 1 ELSE 0 END) AS ativos
         FROM medicamentos WHERE principio_norm = ?1 OR principio_norm LIKE ?2 ESCAPE '\\' OR principio_norm LIKE ?3 ESCAPE '\\'
        GROUP BY nome_produto ORDER BY ativos DESC LIMIT 40`,
      q, escapeLike(`${q} `), `%${q.replaceAll("%", "").replaceAll("_", "")}%`,
    );
    if (!dcb.length && !ing.length && !alias.length) {
      const cands = await all(db, "SELECT numero, nome FROM dcb WHERE nome_norm LIKE ?1 ESCAPE '\\' ORDER BY length(nome) LIMIT 15", escapeLike(q));
      if (cands.length) return ambiguous("principio_ativo", input, cands, "Nome exato não está na DCB; há denominações com esse prefixo.");
      return notFound("principio_ativo", input, "Princípio ativo não encontrado na DCB da base.") as Envelope<Row>;
    }
    const controle = ing.length ? await controlStatus(db, ing.map((i) => String(i.id))) : [];
    return resolved("principio_ativo", input, {
      nome: input.nome, dcb, ingrediente: ing, via_alias: alias, produtos_com_o_principio: produtos, controle_especial: controle,
    }, { provenance: { database: "clinical-terminology", tables: ["dcb", "drug_ingredients", "medicamentos", "substance_classifications"] } });
  });
}

const HYDRATE = /\s+(?:(?:mono|di|tri|tetra|penta|hexa|hepta|hemi|sesqui)\s?-?\s?)?h?idratad[oa]$|\s+anidr[oa]$/;

/**
 * Base de um sal pelo nome ("dimesilato de lisdexanfetamina" → "lisdexanfetamina",
 * "succinato de desvenlafaxina monoidratado" → "desvenlafaxina"). A maior parte dos sais
 * em drug_ingredients não tem base_moiety preenchido; sem isso a lista de controle da base não aparece.
 */
export function saltBase(name: string): string | null {
  const n = normalizeTerm(name);
  const i = n.indexOf(" de ");
  if (i <= 0) return null;
  const base = n.slice(i + 4).replace(HYDRATE, "").trim();
  return base && base !== n ? base : null;
}

async function resolveIngredientIds(db: D1Database, nome: string): Promise<{ ids: string[]; names: string[] }> {
  const r = await resolveIngredientIdsExact(db, nome);
  // Sais sem base_moiety: acrescenta a base pelo nome (só se a base existir como ingrediente).
  const bases = new Set<string>();
  for (const n of [nome, ...r.names]) {
    const b = saltBase(n);
    if (b) bases.add(b);
  }
  if (bases.size) {
    const list = [...bases];
    const ph = list.map((_, i) => `?${i + 1}`).join(",");
    const rows = await all<{ id: string; name: string }>(db, `SELECT id, name FROM drug_ingredients WHERE name_norm IN (${ph})`, ...list);
    for (const row of rows) {
      if (!r.ids.includes(row.id)) {
        r.ids.push(row.id);
        r.names.push(row.name);
      }
    }
  }
  return r;
}

async function resolveIngredientIdsExact(db: D1Database, nome: string): Promise<{ ids: string[]; names: string[] }> {
  const q = normalizeTerm(nome);
  if (!q || !(await hasTable(db, "drug_ingredients"))) return { ids: [], names: [] };
  // Nome exato, sais cuja base é o nome, e a base quando o nome é um sal.
  let rows = await all<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM drug_ingredients WHERE name_norm = ?1 OR base_moiety = ?1
     UNION SELECT b.id, b.name FROM drug_ingredients s JOIN drug_ingredients b ON b.name_norm = s.base_moiety WHERE s.name_norm = ?1`,
    q,
  );
  if (!rows.length && (await hasTable(db, "drug_aliases"))) {
    rows = await all(db, `SELECT DISTINCT i.id, i.name FROM drug_aliases a JOIN drug_ingredients i ON i.id = a.ingredient_id WHERE a.normalized_form = ?1`, q);
  }
  if (!rows.length) {
    // Nome comercial → ingredientes do produto (e suas bases).
    rows = await all(
      db,
      `SELECT DISTINCT i.id, i.name FROM drug_products p JOIN drug_product_ingredients pi ON pi.product_id = p.id
        JOIN drug_ingredients i ON i.id = pi.ingredient_id WHERE p.brand_norm = ?1
       UNION SELECT DISTINCT b.id, b.name FROM drug_products p JOIN drug_product_ingredients pi ON pi.product_id = p.id
        JOIN drug_ingredients i ON i.id = pi.ingredient_id JOIN drug_ingredients b ON b.name_norm = i.base_moiety WHERE p.brand_norm = ?1`,
      q,
    );
  }
  return { ids: rows.map((r) => r.id), names: rows.map((r) => r.name) };
}

async function controlStatus(db: D1Database, ingredientIds: string[]): Promise<Row[]> {
  if (!ingredientIds.length || !(await hasTable(db, "substance_classifications"))) return [];
  const ph = ingredientIds.map((_, i) => `?${i + 1}`).join(",");
  return all(
    db,
    `SELECT sc.id AS classification_id, i.name AS substancia, cl.code AS lista, cl.name AS lista_nome, sc.scope_note, sc.valid_from, sc.valid_to,
            sv.act_ref, sd.canonical_url
       FROM substance_classifications sc
       JOIN drug_ingredients i ON i.id = sc.ingredient_id
       JOIN controlled_lists cl ON cl.id = sc.controlled_list_id
       JOIN source_versions sv ON sv.id = sc.source_version_id
       JOIN source_documents sd ON sd.id = sv.source_document_id
      WHERE sc.ingredient_id IN (${ph}) AND (sc.valid_to IS NULL OR sc.valid_to > strftime('%Y-%m-%d','now'))`,
    ...ingredientIds,
  ).then(async (rows) => {
    if (!rows.length) return rows;
    const ids = rows.map((r) => String(r.classification_id));
    const ads = await all(db, `SELECT classification_id, raw_expression FROM classification_adendums WHERE classification_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`, ...ids);
    return rows.map((r) => ({ ...r, adendos: ads.filter((a) => a.classification_id === r.classification_id).map((a) => a.raw_expression) }));
  });
}

// ---------------------------------------------------------------- posologia
export async function posologia(env: Env, input: { principio: string; cid?: string; populacao?: string }): Promise<Envelope<Row>> {
  return guard("posologia", input, async () => {
    if (!input?.principio) throw new TypeError("principio obrigatório");
    const db = env.TERMINOLOGY;
    if (!(await hasTable(db, "drug_dosing_regimens"))) return notFound("posologia", input, "Modelo expandido ainda não aplicado nesta base.") as Envelope<Row>;
    const { ids, names } = await resolveIngredientIds(db, input.principio);
    if (!ids.length) return notFound("posologia", input, "Princípio ativo não identificado no modelo de identidade.") as Envelope<Row>;
    const ph = ids.map((_, i) => `?${i + 1}`).join(",");
    const binds: unknown[] = [...ids];
    let extra = "";
    if (input.cid) {
      binds.push(normalizeCid(input.cid));
      extra += ` AND (ind.cid_code = ?${binds.length} OR ind.cid_code LIKE ?${binds.length} || '.%' OR substr(ind.cid_code,1,3) = substr(?${binds.length},1,3))`;
    }
    if (input.populacao) {
      binds.push(`%${normalizeTerm(input.populacao)}%`);
      extra += ` AND lower(d.population) LIKE ?${binds.length}`;
    }
    const rows = await all(
      db,
      `SELECT d.id, d.assertion_id, i.name AS principio, ind.condition AS indicacao, ind.cid_code, ind.label_status,
              d.population, d.route, d.dose_initial, d.dose_titration, d.dose_target, d.dose_maintenance, d.dose_max,
              d.interval, d.duration, d.unit, d.adj_renal, d.adj_hepatic, d.adj_elderly, d.adj_pediatric,
              d.adj_pregnancy_lactation, d.withdrawal, d.missed_dose, d.source_text,
              a.review_status, a.extraction_method, a.extraction_confidence, a.valid_from, a.valid_to
         FROM drug_dosing_regimens d
         JOIN drug_indications ind ON ind.id = d.indication_id
         JOIN drug_ingredients i ON i.id = ind.ingredient_id
         JOIN assertions a ON a.id = d.assertion_id
        WHERE ind.ingredient_id IN (${ph}) AND a.review_status <> 'rejected' AND a.review_status <> 'superseded' ${extra}
        ORDER BY ind.label_status, ind.cid_code LIMIT 40`,
      ...binds,
    );
    const { rows: out, allPublished } = await withAssertions(db, rows);
    const env2 = contentEnvelope("posologia", input, out, allPublished, "posologia");
    return { ...env2, provenance: { principios: names } };
  });
}

/** Extrai mg/dia de um texto de dose ("até 200 mg/dia", "50–200 mg 1x/dia"). */
export function parseDailyMg(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  const t = text.replace(",", ".").toLowerCase();
  const m = [...t.matchAll(/(\d+(?:\.\d+)?)\s*(mg|g|mcg|µg)\b/g)];
  if (!m.length) return null;
  const last = m[m.length - 1];
  let v = Number(last[1]);
  if (last[2] === "g") v *= 1000;
  if (last[2] === "mcg" || last[2] === "µg") v /= 1000;
  return Number.isFinite(v) ? v : null;
}

export async function posologiaConferir(
  env: Env,
  input: { principio: string; dose_mg_dia: number; cid?: string; populacao?: string },
): Promise<Envelope<Row>> {
  return guard("posologia_conferencia", input, async () => {
    const dose = Number(input?.dose_mg_dia);
    if (!Number.isFinite(dose) || dose <= 0) throw new TypeError("dose_mg_dia deve ser número positivo");
    const base = await posologia(env, input);
    const rows = (base.results ?? []) as Row[];
    if (!rows.length) return { ...base, domain: "posologia_conferencia" };
    const checks = rows.map((r) => {
      const max = parseDailyMg(r.dose_max);
      const min = parseDailyMg(r.dose_initial);
      const status = max == null ? "sem_maximo_estruturado" : dose > max ? "acima_do_maximo" : min != null && dose < min ? "abaixo_da_dose_inicial" : "dentro_da_faixa";
      return { regime_id: r.id, indicacao: r.indicacao, cid_code: r.cid_code, populacao: r.population, dose_max: r.dose_max, dose_max_mg: max, dose_inicial_mg: min, status, evidence: r.evidence };
    });
    const parsed = checks.filter((c) => c.status !== "sem_maximo_estruturado");
    const conclusive = parsed.length > 0 && base.verdict === "resolved";
    return {
      verdict: conclusive ? "resolved" : "manual_review_required",
      domain: "posologia_conferencia",
      query: input,
      value: {
        dose_mg_dia: dose,
        acima_do_maximo: parsed.some((c) => c.status === "acima_do_maximo"),
        dentro_de_alguma_faixa: parsed.some((c) => c.status === "dentro_da_faixa"),
        conferencias: checks,
      },
      reason: conclusive ? undefined : base.reason ?? "Dose máxima não estruturada em mg/dia na fonte; conferir texto literal.",
    };
  });
}

// ---------------------------------------------------------------- interações / fatos / reações
export async function interacoes(env: Env, input: { principio: string; com?: string }): Promise<Envelope<Row>> {
  return guard("interacoes", input, async () => {
    const db = env.TERMINOLOGY;
    if (!(await hasTable(db, "drug_interactions"))) return notFound("interacoes", input, "Modelo expandido ainda não aplicado.") as Envelope<Row>;
    const { ids } = await resolveIngredientIds(db, String(input?.principio ?? ""));
    if (!ids.length) return notFound("interacoes", input, "Princípio ativo não identificado.") as Envelope<Row>;
    const ph = ids.map((_, i) => `?${i + 1}`).join(",");
    const binds: unknown[] = [...ids];
    let extra = "";
    if (input.com) { binds.push(`%${normalizeTerm(input.com)}%`); extra = ` AND lower(x.counterpart) LIKE ?${binds.length}`; }
    const rows = await all(
      db,
      `SELECT x.id, x.assertion_id, i.name AS principio, x.counterpart_kind, x.counterpart, x.direction, x.mechanism, x.severity, x.recommendation,
              a.review_status, a.extraction_method
         FROM drug_interactions x JOIN drug_ingredients i ON i.id = x.ingredient_id JOIN assertions a ON a.id = x.assertion_id
        WHERE x.ingredient_id IN (${ph}) AND a.review_status NOT IN ('rejected','superseded') ${extra} LIMIT 60`,
      ...binds,
    );
    const { rows: out, allPublished } = await withAssertions(db, rows);
    return contentEnvelope("interacoes", input, out, allPublished, "interações");
  });
}

export async function fatos(env: Env, input: { principio: string; tipo?: string }): Promise<Envelope<Row>> {
  return guard("fatos", input, async () => {
    const db = env.TERMINOLOGY;
    if (!(await hasTable(db, "drug_clinical_facts"))) return notFound("fatos", input, "Modelo expandido ainda não aplicado.") as Envelope<Row>;
    const { ids } = await resolveIngredientIds(db, String(input?.principio ?? ""));
    if (!ids.length) return notFound("fatos", input, "Princípio ativo não identificado.") as Envelope<Row>;
    const ph = ids.map((_, i) => `?${i + 1}`).join(",");
    const binds: unknown[] = [...ids];
    let extra = "";
    if (input.tipo) { binds.push(input.tipo); extra = ` AND f.fact_type = ?${binds.length}`; }
    const rows = await all(
      db,
      `SELECT f.id, f.assertion_id, i.name AS principio, f.fact_type, f.scope_population, f.content, f.severity, a.review_status
         FROM drug_clinical_facts f JOIN drug_ingredients i ON i.id = f.ingredient_id JOIN assertions a ON a.id = f.assertion_id
        WHERE f.ingredient_id IN (${ph}) AND a.review_status NOT IN ('rejected','superseded') ${extra} LIMIT 80`,
      ...binds,
    );
    const reac = await all(
      db,
      `SELECT r.id, r.assertion_id, r.reaction, r.frequency, r.seriousness, r.population, a.review_status
         FROM drug_adverse_reactions r JOIN assertions a ON a.id = r.assertion_id
        WHERE r.ingredient_id IN (${ph}) AND a.review_status NOT IN ('rejected','superseded') LIMIT 80`,
      ...ids,
    );
    const { rows: out, allPublished } = await withAssertions(db, [...rows, ...reac.map((r) => ({ ...r, fact_type: "adverse_reaction" }))]);
    return contentEnvelope("fatos", input, out, allPublished, "fatos de bula/protocolo");
  });
}

// ---------------------------------------------------------------- normas de prescrição
export async function normas(env: Env, input: { principio?: string; lista?: string; tipo_receita?: string }): Promise<Envelope<Row>> {
  return guard("normas", input, async () => {
    const db = env.TERMINOLOGY;
    if (!(await hasTable(db, "prescription_rules"))) return notFound("normas", input, "Modelo expandido ainda não aplicado.") as Envelope<Row>;
    let listCodes: string[] = [];
    let classif: Row[] = [];
    let ingIds: string[] = [];
    if (input?.principio) {
      ingIds = (await resolveIngredientIds(db, input.principio)).ids;
      classif = await controlStatus(db, ingIds);
      listCodes = classif.map((c) => String(c.lista));
      if (!ingIds.length) {
        // Sem identidade expandida: tenta a DCB legada para dizer ao menos que o nome existe.
        const dcb = await first(db, "SELECT nome FROM dcb WHERE nome_norm = ?1", normalizeTerm(input.principio));
        if (!dcb) return notFound("normas", input, "Substância não encontrada.") as Envelope<Row>;
      }
    }
    if (input?.lista) listCodes.push(input.lista.toUpperCase());
    const conds: string[] = [];
    const binds: unknown[] = [];
    if (listCodes.length) conds.push(`cl.code IN (${listCodes.map((c) => { binds.push(c); return `?${binds.length}`; }).join(",")})`);
    if (ingIds.length) conds.push(`r.ingredient_id IN (${ingIds.map((c) => { binds.push(c); return `?${binds.length}`; }).join(",")})`);
    if (input?.tipo_receita) { binds.push(input.tipo_receita.toUpperCase()); conds.push(`t.code = ?${binds.length}`); }
    if (!conds.length) {
      if (input?.principio) {
        return resolved("normas", input, { substancia: input.principio, controle_especial: [], regras: [] }, {
          reason: "Substância sem classificação vigente em lista de controle especial na base.",
        });
      }
      throw new TypeError("informe principio, lista ou tipo_receita");
    }
    const rules = await all(
      db,
      `SELECT r.*, t.code AS tipo_receita, t.name AS tipo_receita_nome, cl.code AS lista, a.review_status, a.valid_from AS vigencia_inicio, a.valid_to AS vigencia_fim
         FROM prescription_rules r
         JOIN assertions a ON a.id = r.assertion_id
         LEFT JOIN prescription_types t ON t.id = r.prescription_type_id
         LEFT JOIN controlled_lists cl ON cl.id = r.controlled_list_id
        WHERE (${conds.join(" OR ")}) AND a.review_status NOT IN ('rejected','superseded')
          AND (a.valid_to IS NULL OR a.valid_to > strftime('%Y-%m-%d','now'))
        ORDER BY r.specificity_rank LIMIT 30`,
      ...binds,
    );
    const ruleIds = rules.map((r) => String(r.id));
    const ph = ruleIds.map((_, i) => `?${i + 1}`).join(",");
    const [limits, reqs, scopes] = ruleIds.length
      ? await Promise.all([
          all(db, `SELECT * FROM rule_limits WHERE rule_id IN (${ph})`, ...ruleIds),
          all(db, `SELECT * FROM rule_requirements WHERE rule_id IN (${ph})`, ...ruleIds),
          all(db, `SELECT * FROM prescriber_scopes WHERE rule_id IN (${ph})`, ...ruleIds),
        ])
      : [[], [], []];
    const enriched = rules.map((r) => ({
      ...r,
      limites: limits.filter((l) => l.rule_id === r.id),
      exigencias: reqs.filter((l) => l.rule_id === r.id),
      prescritores: scopes.filter((l) => l.rule_id === r.id),
    }));
    const { rows: out, allPublished } = await withAssertions(db, enriched);
    const tipos = listCodes.length
      ? await all(
          db,
          `SELECT t.code, t.name, v.color, v.channel, v.physical_copy_count, v.retention_required, v.model_ref, v.valid_from, v.valid_to
             FROM prescription_types t JOIN prescription_type_versions v ON v.prescription_type_id = t.id
            WHERE v.valid_to IS NULL OR v.valid_to > strftime('%Y-%m-%d','now')`,
        )
      : [];
    if (!out.length) {
      return {
        verdict: classif.length ? "manual_review_required" : "not_found",
        domain: "normas",
        query: input,
        value: { controle_especial: classif, regras: [], tipos_receita: tipos },
        reason: classif.length ? "Classificação em lista encontrada, sem regra de prescrição estruturada para ela." : "Sem regras de prescrição na base para a consulta.",
      };
    }
    return {
      verdict: allPublished ? "resolved" : "manual_review_required",
      domain: "normas",
      query: input,
      value: { controle_especial: classif, regras: out, tipos_receita: tipos },
      reason: allPublished ? undefined : "Regras extraídas de ato normativo oficial com trecho literal, sem revisão publicada.",
    };
  });
}

// ---------------------------------------------------------------- protocolos (PCDT/RENAME)
export async function protocolos(env: Env, input: { cid?: string; condicao?: string; principio?: string }): Promise<Envelope<Row>> {
  return guard("protocolos", input, async () => {
    const db = env.TERMINOLOGY;
    if (!(await hasTable(db, "drug_indications"))) return notFound("protocolos", input, "Modelo expandido ainda não aplicado.") as Envelope<Row>;
    const conds: string[] = ["ind.label_status = 'guideline_supported'"];
    const binds: unknown[] = [];
    if (input?.cid) { binds.push(normalizeCid(input.cid)); conds.push(`(ind.cid_code = ?${binds.length} OR substr(ind.cid_code,1,3) = substr(?${binds.length},1,3))`); }
    if (input?.condicao) { binds.push(`%${normalizeTerm(input.condicao)}%`); conds.push(`lower(ind.condition) LIKE ?${binds.length}`); }
    if (input?.principio) {
      const { ids } = await resolveIngredientIds(db, input.principio);
      if (!ids.length) return notFound("protocolos", input, "Princípio ativo não identificado.") as Envelope<Row>;
      conds.push(`ind.ingredient_id IN (${ids.map((id) => { binds.push(id); return `?${binds.length}`; }).join(",")})`);
    }
    if (binds.length === 0) throw new TypeError("informe cid, condicao ou principio");
    const rows = await all(
      db,
      `SELECT ind.id, ind.assertion_id, ind.condition AS condicao, ind.cid_code, c.descricao AS cid_descricao, ind.population, ind.therapeutic_goal,
              i.name AS principio, a.review_status,
              (SELECT sd.title FROM assertion_evidence ae JOIN source_versions sv ON sv.id = ae.source_version_id JOIN source_documents sd ON sd.id = sv.source_document_id WHERE ae.assertion_id = ind.assertion_id LIMIT 1) AS protocolo
         FROM drug_indications ind
         LEFT JOIN drug_ingredients i ON i.id = ind.ingredient_id
         LEFT JOIN cid10 c ON c.codigo = ind.cid_code
         JOIN assertions a ON a.id = ind.assertion_id
        WHERE ${conds.join(" AND ")} AND a.review_status NOT IN ('rejected','superseded')
        ORDER BY ind.cid_code, i.name LIMIT 80`,
      ...binds,
    );
    const { rows: out, allPublished } = await withAssertions(db, rows);
    return contentEnvelope("protocolos", input, out, allPublished, "protocolos clínicos (PCDT)");
  });
}

// ---------------------------------------------------------------- léxico unificado
export async function lexicon(env: Env, input: { termo: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("lexico_terminologico", input, async () => {
    const q = normalizeTerm(String(input?.termo ?? ""));
    if (!q) throw new TypeError("termo obrigatório");
    const db = env.TERMINOLOGY;
    const limit = clampLimit(input.limit, 20, 50);
    const [cid, dcb, med] = await Promise.all([
      all(db, "SELECT 'cid10' AS dominio, codigo AS id, descricao AS rotulo FROM cid10 WHERE descricao_norm = ?1 LIMIT 5", q),
      all(db, "SELECT 'dcb' AS dominio, numero AS id, nome AS rotulo FROM dcb WHERE nome_norm = ?1 LIMIT 5", q),
      all(db, "SELECT DISTINCT 'medicamento' AS dominio, registro AS id, nome_produto AS rotulo FROM medicamentos WHERE nome_norm = ?1 LIMIT 5", q),
    ]);
    const lex = (await hasTable(db, "terminology_lexicon"))
      ? await all(
          db,
          `SELECT l.concept_type AS dominio, l.concept_id AS id, l.surface_form AS rotulo, l.lasa_flag, l.ambiguity_count, l.review_status
             FROM terminology_lexicon l WHERE l.normalized_form = ?1 LIMIT ?2`, q, limit,
        )
      : [];
    const results = [...cid, ...dcb, ...med, ...lex];
    if (!results.length) return notFound("lexico_terminologico", input) as Envelope<Row>;
    const family = (d: unknown) => (d === "dcb" || d === "ingredient" ? "principio_ativo" : d === "cid10" || d === "diagnosis" ? "cid10" : d === "brand" || d === "medicamento" ? "medicamento" : String(d));
    const domains = new Set(results.map((r) => family(r.dominio)));
    if (domains.size > 1) return ambiguous("lexico_terminologico", input, results, "O termo corresponde a conceitos de mais de um domínio.");
    return list("lexico_terminologico", input, results);
  });
}

export async function stats(env: Env): Promise<Row> {
  const db = env.TERMINOLOGY;
  const legacy = await first(db, `SELECT (SELECT count(*) FROM cid10) AS cid10, (SELECT count(*) FROM dcb) AS dcb, (SELECT count(*) FROM medicamentos) AS medicamentos`);
  const expandedTables = [
    "source_documents", "source_versions", "assertions", "assertion_evidence", "drug_ingredients", "drug_products",
    "drug_product_ingredients", "drug_presentations", "drug_registrations", "drug_market_evidence", "organizations",
    "drug_indications", "drug_dosing_regimens", "drug_clinical_facts", "drug_adverse_reactions", "drug_interactions",
    "controlled_lists", "substance_classifications", "prescription_types", "prescription_rules", "rule_limits",
    "rule_requirements", "terminology_lexicon", "ingestion_runs",
  ];
  const expanded: Record<string, number | null> = {};
  if (await hasTable(db, "assertions")) {
    const sql = `SELECT ${expandedTables.map((t) => `(SELECT count(*) FROM ${t}) AS ${t}`).join(", ")}`;
    Object.assign(expanded, await first(db, sql));
  } else for (const t of expandedTables) expanded[t] = null;
  return { legacy, expanded, schema_expandido_aplicado: expanded.assertions !== null };
}

function safeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return v; }
}
