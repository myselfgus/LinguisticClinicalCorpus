-- =============================================================================
-- 0003_regulatory_status.sql  (Domínio C — registro, mercado, controle especial)
-- Separa REGISTRO de MERCADO de DISPONIBILIDADE (contrato §5). Status de mercado
-- é DERIVADO de sinais + data, nunca um booleano produz_atualmente (REQ-009).
-- =============================================================================

-- Registro Anvisa (vínculo produto/ingrediente + situação + datas).
CREATE TABLE IF NOT EXISTS drug_registrations (
  id             TEXT PRIMARY KEY,
  product_id     TEXT REFERENCES drug_products(id),
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  registration_no TEXT NOT NULL,          -- registro Anvisa (texto)
  regulatory_category TEXT,               -- categoria regulatória
  status         TEXT NOT NULL,           -- valid, expired, cancelled, suspended
  granted_at     TEXT,
  expires_at     TEXT,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  CHECK (status IN ('valid','expired','cancelled','suspended')),
  CHECK ( (product_id IS NOT NULL) OR (ingredient_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_reg_product ON drug_registrations(product_id);
CREATE INDEX IF NOT EXISTS idx_reg_no      ON drug_registrations(registration_no);

-- Evidência de mercado: um sinal datado por linha; status DERIVADO exposto com verified_at.
CREATE TABLE IF NOT EXISTS drug_market_evidence (
  id             TEXT PRIMARY KEY,
  product_id     TEXT REFERENCES drug_products(id),
  presentation_id TEXT REFERENCES drug_presentations(id),
  signal_type    TEXT NOT NULL,           -- active_registration, seen_in_cmed, current_leaflet, discontinuation, reactivation, alert_recall
  observed_at    TEXT NOT NULL,
  valid_from     TEXT,
  valid_to       TEXT,
  derived_status TEXT,                     -- likely_marketed, temporarily_discontinued, permanently_discontinued, registration_cancelled, unknown
  confidence     REAL,                     -- 0..1 (do processo, não certeza clínica)
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  CHECK (signal_type IN ('active_registration','seen_in_cmed','current_leaflet','discontinuation','reactivation','alert_recall')),
  CHECK (derived_status IS NULL OR derived_status IN
    ('likely_marketed','temporarily_discontinued','permanently_discontinued','registration_cancelled','unknown'))
);
CREATE INDEX IF NOT EXISTS idx_market_product ON drug_market_evidence(product_id);
CREATE INDEX IF NOT EXISTS idx_market_signal  ON drug_market_evidence(signal_type, observed_at);

-- Controle especial no nível da SUBSTÂNCIA (ponte com a Portaria 344; detalhe fino em 0005).
-- Mantida aqui por ser propriedade regulatória do ingrediente; as regras de receita ficam em E.
CREATE TABLE IF NOT EXISTS controlled_substance_rules (
  id             TEXT PRIMARY KEY,
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  list_code      TEXT NOT NULL,           -- A1,A2,A3,B1,B2,C1,C2,C3,C5,D1... (histórico C4 permitido com valid_to)
  prescription_type_hint TEXT,            -- pista; a regra resolvida vem de E
  restriction_note TEXT,
  norm_ref       TEXT,                    -- ato normativo
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,                     -- C4: sempre com valid_to (histórico)
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_csr_ing  ON controlled_substance_rules(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_csr_list ON controlled_substance_rules(list_code);
