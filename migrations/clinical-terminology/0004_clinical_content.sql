-- =============================================================================
-- 0004_clinical_content.sql  (Domínio D — conteúdo clínico)
-- Toda linha exige escopo (ingrediente/produto/apresentação + população) e ancora
-- proveniência/revisão/vigência/release na CAMADA DE ASSERÇÕES via assertion_id
-- (P0.1: multi-fonte + confiança decomposta). on_label/guideline/off_label separados
-- (REQ-005). Posologia NUNCA é campo único de texto por princípio ativo (REQ-006).
-- Publicação é garantida no nível da VIEW: só sai linha cuja asserção está publicada
-- no release corrente (o banco não "vaza" fato sem evidência).
-- =============================================================================

-- Indicação (aprovada / diretriz / off-label), por escopo.
CREATE TABLE IF NOT EXISTS drug_indications (
  id             TEXT PRIMARY KEY,
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),   -- proveniência + revisão + release + vigência
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  condition      TEXT NOT NULL,
  cid_code       TEXT REFERENCES cid10(codigo),   -- liga ao CID legado quando aplicável
  population     TEXT,                     -- adulto, pediátrico, idoso, gestante...
  label_status   TEXT NOT NULL,            -- on_label, guideline_supported, off_label
  therapeutic_goal TEXT,
  CHECK (label_status IN ('on_label','guideline_supported','off_label')),
  CHECK ( (ingredient_id IS NOT NULL) OR (product_id IS NOT NULL) OR (presentation_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_ind_ing    ON drug_indications(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_ind_label  ON drug_indications(label_status);
CREATE INDEX IF NOT EXISTS idx_ind_cid    ON drug_indications(cid_code);
CREATE INDEX IF NOT EXISTS idx_ind_assert ON drug_indications(assertion_id);

-- Posologia estruturada, ligada a indicação/população/forma/via/unidade.
CREATE TABLE IF NOT EXISTS drug_dosing_regimens (
  id             TEXT PRIMARY KEY,
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),
  indication_id  TEXT NOT NULL REFERENCES drug_indications(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  population     TEXT NOT NULL,
  route          TEXT NOT NULL,
  dose_initial   TEXT,
  dose_titration TEXT,
  dose_target    TEXT,
  dose_maintenance TEXT,
  dose_max       TEXT,
  interval       TEXT,
  duration       TEXT,
  unit           TEXT NOT NULL,            -- unidade estruturada exigida
  adj_renal      TEXT,
  adj_hepatic    TEXT,
  adj_elderly    TEXT,
  adj_pediatric  TEXT,
  adj_pregnancy_lactation TEXT,
  withdrawal     TEXT,
  missed_dose    TEXT,
  source_text    TEXT                      -- texto original da fonte
);
CREATE INDEX IF NOT EXISTS idx_dose_ind    ON drug_dosing_regimens(indication_id);
CREATE INDEX IF NOT EXISTS idx_dose_assert ON drug_dosing_regimens(assertion_id);

-- Fato clínico geral (mecanismo, PK/PD, contraindicação, advertência, superdose...).
CREATE TABLE IF NOT EXISTS drug_clinical_facts (
  id             TEXT PRIMARY KEY,
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  fact_type      TEXT NOT NULL,            -- mechanism, pharmacodynamics, pharmacokinetics, onset, efficacy_outcome, contraindication, warning, precaution, overdose, storage, monitoring
  scope_population TEXT,
  content        TEXT NOT NULL,
  severity       TEXT,
  CHECK ( (ingredient_id IS NOT NULL) OR (product_id IS NOT NULL) OR (presentation_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_fact_ing    ON drug_clinical_facts(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_fact_type   ON drug_clinical_facts(fact_type);
CREATE INDEX IF NOT EXISTS idx_fact_assert ON drug_clinical_facts(assertion_id);

-- Reação adversa (frequência só quando a fonte fornece; sem inferência — CLN-004).
CREATE TABLE IF NOT EXISTS drug_adverse_reactions (
  id             TEXT PRIMARY KEY,
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  reaction       TEXT NOT NULL,
  frequency      TEXT,                     -- NULL quando a fonte não fornece
  seriousness    TEXT,
  reversibility  TEXT,
  management     TEXT,
  population     TEXT,
  CHECK ( (ingredient_id IS NOT NULL) OR (product_id IS NOT NULL) OR (presentation_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_adr_ing    ON drug_adverse_reactions(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_adr_assert ON drug_adverse_reactions(assertion_id);

-- Interação (medicamento/substância/alimento/exame/doença).
CREATE TABLE IF NOT EXISTS drug_interactions (
  id             TEXT PRIMARY KEY,
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  counterpart_kind TEXT NOT NULL,          -- drug, substance, food, lab_test, disease
  counterpart    TEXT NOT NULL,
  direction      TEXT,
  mechanism      TEXT,
  severity       TEXT,
  recommendation TEXT,
  CHECK (counterpart_kind IN ('drug','substance','food','lab_test','disease'))
);
CREATE INDEX IF NOT EXISTS idx_intx_ing    ON drug_interactions(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_intx_assert ON drug_interactions(assertion_id);
