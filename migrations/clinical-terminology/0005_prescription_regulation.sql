-- =============================================================================
-- 0005_prescription_regulation.sql  (Domínio E — regulação de prescrição/dispensação)
-- Reutiliza B (ingrediente/produto/apresentação/empresa) e A (proveniência).
-- Resolve regra por ESPECIFICIDADE (contrato §4). "Sem teto federal" é um FATO
-- positivo (limit_kind='not_federally_specified'), nunca 0 nem NULL mudo.
-- =============================================================================

-- Tipo documental (identidade estável): A, B, B2, C2, RCE, Talidomida, Lenalidomida, retida...
CREATE TABLE IF NOT EXISTS prescription_types (
  id          TEXT PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,      -- NA, NB, NB2, NC2, RCE, NR_TALIDOMIDA, NR_LENALIDOMIDA, RETIDA_471...
  name        TEXT NOT NULL,
  description TEXT
);

-- Versão do tipo documental (cor, modelo, canal, cópias, retenção, vigência).
CREATE TABLE IF NOT EXISTS prescription_type_versions (
  id             TEXT PRIMARY KEY,
  prescription_type_id TEXT NOT NULL REFERENCES prescription_types(id),
  color          TEXT,                    -- amarela, azul, branca...
  model_ref      TEXT,                    -- modelo físico vigente (ex.: v2 2026)
  channel        TEXT NOT NULL DEFAULT 'both',  -- physical, electronic, both
  physical_copy_count INTEGER,
  retained_copy_number INTEGER,
  retention_required INTEGER NOT NULL DEFAULT 0,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  CHECK (channel IN ('physical','electronic','both'))
);
CREATE INDEX IF NOT EXISTS idx_ptv_type ON prescription_type_versions(prescription_type_id);

-- Listas de controle (identidade, inclusive históricas como C4).
CREATE TABLE IF NOT EXISTS controlled_lists (
  id          TEXT PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,      -- A1,A2,A3,B1,B2,C1,C2,C3,C5,D1,C4(histórico)...
  name        TEXT,
  is_historical INTEGER NOT NULL DEFAULT 0
);

-- Versão normativa de uma lista (situação + vigência + contagem nominal p/ reconciliação).
CREATE TABLE IF NOT EXISTS controlled_list_versions (
  id             TEXT PRIMARY KEY,
  controlled_list_id TEXT NOT NULL REFERENCES controlled_lists(id),
  nominal_count  INTEGER,                 -- controle de reconciliação da captura (não regra eterna)
  status         TEXT NOT NULL,           -- in_force, historical
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  CHECK (status IN ('in_force','historical'))
);

-- Classificação temporal ingrediente↔lista (com alcance e fonte).
CREATE TABLE IF NOT EXISTS substance_classifications (
  id             TEXT PRIMARY KEY,
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  controlled_list_id TEXT NOT NULL REFERENCES controlled_lists(id),
  scope_note     TEXT,                    -- sal/éster/isômero/preparação alcançada pela definição
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  UNIQUE(ingredient_id, controlled_list_id, valid_from)
);
CREATE INDEX IF NOT EXISTS idx_sclass_ing  ON substance_classifications(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_sclass_list ON substance_classifications(controlled_list_id);

-- Adendo: exceção estruturada por forma/via/concentração/associação/uso (mais específico que a lista).
CREATE TABLE IF NOT EXISTS classification_adendums (
  id             TEXT PRIMARY KEY,
  classification_id TEXT NOT NULL REFERENCES substance_classifications(id),
  applies_form   TEXT,                    -- forma farmacêutica alvo (NULL = qualquer)
  applies_route  TEXT,
  applies_strength TEXT,
  applies_combination TEXT,
  applies_use    TEXT,
  effect         TEXT NOT NULL,           -- reclassify_to:<list>, exempt, add_requirement:<...>
  target_list_id TEXT REFERENCES controlled_lists(id),
  raw_expression TEXT,                    -- JSON só p/ a expressão original rara (não esconde regra)
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT
);
CREATE INDEX IF NOT EXISTS idx_adendum_class ON classification_adendums(classification_id);

-- Regra CONFIRMADA de produto/apresentação (topo da precedência). Aponta para a REGRA
-- COMPLETA (P0.4) — validade, retenção, limites, termos, competência, canal, exceções —
-- não apenas para o tipo de receita resolvido.
CREATE TABLE IF NOT EXISTS product_sale_rules (
  id             TEXT PRIMARY KEY,
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  prescription_rule_id TEXT NOT NULL REFERENCES prescription_rules(id),  -- regra completa
  sale_category  TEXT,                    -- otc, prescription, prescription_retained
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  CHECK ( (product_id IS NOT NULL) OR (presentation_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_psr_prod ON product_sale_rules(product_id);
CREATE INDEX IF NOT EXISTS idx_psr_pres ON product_sale_rules(presentation_id);

-- Regra de prescrição/dispensação (validade, retenção, canal, jurisdição). Vínculos opcionais
-- conforme o NÍVEL da regra (tipo, lista, substância, produto, apresentação).
CREATE TABLE IF NOT EXISTS prescription_rules (
  id             TEXT PRIMARY KEY,
  prescription_type_id TEXT REFERENCES prescription_types(id),
  controlled_list_id TEXT REFERENCES controlled_lists(id),
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  jurisdiction_code TEXT NOT NULL DEFAULT 'BR',   -- federal por padrão
  specificity_rank INTEGER NOT NULL,      -- 1=produto/apresentação .. 5=categoria geral (contrato §4)
  patient_kind   TEXT NOT NULL DEFAULT 'human',   -- human, veterinary
  channel        TEXT NOT NULL DEFAULT 'both',    -- physical, electronic, both
  retention_required INTEGER NOT NULL DEFAULT 0,
  physical_copy_count INTEGER,
  retained_copy_number INTEGER,
  validity_value INTEGER,                 -- prazo de validade da receita
  validity_unit  TEXT,                    -- days...
  max_items      INTEGER,                 -- nº de substâncias/itens (ex.: C1 até 3; NÃO herdar p/ C5)
  excess_allowed INTEGER NOT NULL DEFAULT 0,  -- excesso mediante justificativa
  excess_requirements TEXT,
  continuous_use_window_days INTEGER,     -- ex.: aquisições dentro de 90 dias
  sncr_integration TEXT,                  -- required, optional, not_applicable
  sngpc_bookkeeping TEXT,
  signature_required TEXT,                -- icp_brasil_qualified, advanced_or_qualified...
  assertion_id   TEXT NOT NULL REFERENCES assertions(id),  -- proveniência(multi-fonte)+revisão+release+vigência
  CHECK (patient_kind IN ('human','veterinary')),
  CHECK (channel IN ('physical','electronic','both')),
  CHECK (specificity_rank BETWEEN 1 AND 5)
);
CREATE INDEX IF NOT EXISTS idx_prule_type ON prescription_rules(prescription_type_id);
CREATE INDEX IF NOT EXISTS idx_prule_list ON prescription_rules(controlled_list_id);
CREATE INDEX IF NOT EXISTS idx_prule_spec ON prescription_rules(specificity_rank);

-- Limites TIPADOS (ampolas, dias, ciclos, dose/dia, qtd por período). "Sem teto" é fato positivo.
CREATE TABLE IF NOT EXISTS rule_limits (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT NOT NULL REFERENCES prescription_rules(id),
  limit_kind  TEXT NOT NULL,              -- ampoules, treatment_days, cycles, daily_dose, qty_per_period, not_federally_specified
  value_num   REAL,                       -- NULL quando limit_kind='not_federally_specified'
  value_unit  TEXT,
  period_days INTEGER,
  note        TEXT,
  CHECK (limit_kind IN ('ampoules','treatment_days','cycles','daily_dose','qty_per_period','not_federally_specified')),
  -- 'not_federally_specified' NUNCA carrega value_num (evita confundir ausência com zero)
  CHECK ( (limit_kind='not_federally_specified' AND value_num IS NULL) OR (limit_kind<>'not_federally_specified') )
);
CREATE INDEX IF NOT EXISTS idx_rlimit_rule ON rule_limits(rule_id);

-- Requisitos (campos, termos, justificativas, testes, cadastros, autorizações).
CREATE TABLE IF NOT EXISTS rule_requirements (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT NOT NULL REFERENCES prescription_rules(id),
  requirement_kind TEXT NOT NULL,         -- consent_term, cid_justification, prescriber_registration, pregnancy_test, dispensing_record, patient_id...
  detail      TEXT,
  mandatory   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_rreq_rule ON rule_requirements(rule_id);

-- Escopo do prescritor (profissão, finalidade, programa, espécie, jurisdição, vigência).
CREATE TABLE IF NOT EXISTS prescriber_scopes (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT REFERENCES prescription_rules(id),
  profession  TEXT NOT NULL,              -- physician, dentist, veterinarian, nurse...
  council     TEXT,
  purpose     TEXT,                       -- dental_use, veterinary_use, public_health_program...
  program     TEXT,
  species     TEXT,
  environment TEXT,                       -- ambulatorial, hospitalar, institucional
  jurisdiction_code TEXT NOT NULL DEFAULT 'BR',
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from  TEXT,
  valid_to    TEXT
);
CREATE INDEX IF NOT EXISTS idx_pscope_rule ON prescriber_scopes(rule_id);

-- Modelos documentais (físico/eletrônico, versão, impressão, transição).
CREATE TABLE IF NOT EXISTS document_templates (
  id          TEXT PRIMARY KEY,
  prescription_type_id TEXT REFERENCES prescription_types(id),
  medium      TEXT NOT NULL,              -- physical, electronic
  version_ref TEXT,                       -- ex.: modelo físico v2 (2026-03-16)
  mandatory_from TEXT,
  allowed_until  TEXT,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  CHECK (medium IN ('physical','electronic'))
);

-- Capacidade OPERACIONAL versionada (SNCR/integrações/canais) — separada da existência legal.
CREATE TABLE IF NOT EXISTS operational_capabilities (
  id          TEXT PRIMARY KEY,
  capability  TEXT NOT NULL,              -- sncr_production, electronic_emission_integration...
  available   INTEGER NOT NULL DEFAULT 0,
  as_of       TEXT NOT NULL,
  expected_by TEXT,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_opcap_cap ON operational_capabilities(capability, as_of);

-- Camada jurisdicional adicional (estadual/municipal/institucional/programa).
CREATE TABLE IF NOT EXISTS jurisdiction_overlays (
  id          TEXT PRIMARY KEY,
  base_rule_id TEXT REFERENCES prescription_rules(id),
  jurisdiction_code TEXT NOT NULL,        -- BR-SP, BR-RJ, program:..., institution:...
  additional_requirement TEXT NOT NULL,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from  TEXT,
  valid_to    TEXT
);
CREATE INDEX IF NOT EXISTS idx_joverlay_rule ON jurisdiction_overlays(base_rule_id);
