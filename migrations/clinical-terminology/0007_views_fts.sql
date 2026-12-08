-- =============================================================================
-- 0007_views_fts.sql  (Views de consumo + FTS5 reconstruível)
-- Views expõem SOMENTE o release publicado (contrato §8.3). FTS derivado e
-- reconstruível por migration (OPS-003; export do D1 não inclui virtual tables).
-- =============================================================================

-- Release publicado corrente (singleton). Toda view de consumo passa por aqui.
-- "Publicado" = asserção com review_status='published' E release = ponteiro corrente.

-- Léxico do release atual (o que a IA lê para correção/confirmação de termos).
DROP VIEW IF EXISTS v_terminology_lexicon_current;
CREATE VIEW v_terminology_lexicon_current AS
SELECT l.*
FROM terminology_lexicon l
JOIN current_release_pointer p ON p.release_id = l.release_id
WHERE l.review_status = 'published';

-- Bulário atual: identidade + status de mercado + indicação on_label publicada.
-- A indicação só aparece se a ASSERÇÃO que a sustenta está publicada no release corrente.
DROP VIEW IF EXISTS v_bulario_atual;
CREATE VIEW v_bulario_atual AS
SELECT
  i.id             AS ingredient_id,
  i.dcb_number,
  i.name           AS ingredient_name,
  p.id             AS product_id,
  p.brand_name,
  pr.id            AS presentation_id,
  pr.strength, pr.dose_form, pr.route, pr.release_kind,
  ind.condition, ind.label_status,
  me.derived_status AS market_status, me.observed_at AS market_verified_at
FROM drug_ingredients i
LEFT JOIN drug_product_ingredients pi ON pi.ingredient_id = i.id
LEFT JOIN drug_products p             ON p.id = pi.product_id
LEFT JOIN drug_presentations pr       ON pr.product_id = p.id
LEFT JOIN drug_indications ind        ON ind.ingredient_id = i.id
      AND ind.label_status = 'on_label'
      AND ind.assertion_id IN (
        SELECT a.id FROM assertions a
        JOIN current_release_pointer cp ON cp.release_id = a.release_id
        WHERE a.review_status = 'published')
LEFT JOIN drug_market_evidence me     ON me.product_id = p.id
WHERE i.status = 'active';

-- Regras de prescrição vigentes (asserção publicada no release corrente).
DROP VIEW IF EXISTS v_current_prescription_rules;
CREATE VIEW v_current_prescription_rules AS
SELECT r.*, t.code AS prescription_type_code, cl.code AS controlled_list_code,
       a.valid_from AS rule_valid_from, a.valid_to AS rule_valid_to
FROM prescription_rules r
JOIN assertions a               ON a.id = r.assertion_id AND a.review_status = 'published'
JOIN current_release_pointer pt ON pt.release_id = a.release_id
LEFT JOIN prescription_types t  ON t.id = r.prescription_type_id
LEFT JOIN controlled_lists   cl ON cl.id = r.controlled_list_id
WHERE (a.valid_to IS NULL OR a.valid_to > strftime('%Y-%m-%d','now'));

-- Requisitos resolvidos por ingrediente/produto/apresentação (ordenados por especificidade).
-- Consumo: filtrar por as_of/jurisdiction e pegar o menor specificity_rank aplicável.
DROP VIEW IF EXISTS v_drug_prescription_requirements;
CREATE VIEW v_drug_prescription_requirements AS
SELECT
  r.id AS rule_id, r.specificity_rank,
  r.ingredient_id, r.product_id, r.presentation_id,
  t.code AS prescription_type_code,
  r.jurisdiction_code, r.patient_kind, r.channel,
  r.retention_required, r.validity_value, r.validity_unit,
  a.valid_from, a.valid_to, a.id AS assertion_id
FROM prescription_rules r
JOIN assertions a               ON a.id = r.assertion_id AND a.review_status = 'published'
JOIN current_release_pointer pt ON pt.release_id = a.release_id
LEFT JOIN prescription_types t  ON t.id = r.prescription_type_id
ORDER BY r.specificity_rank ASC;

-- Modelos documentais permitidos hoje (físico/eletrônico).
DROP VIEW IF EXISTS v_current_document_templates;
CREATE VIEW v_current_document_templates AS
SELECT dt.*, t.code AS prescription_type_code
FROM document_templates dt
LEFT JOIN prescription_types t ON t.id = dt.prescription_type_id
WHERE (dt.allowed_until IS NULL OR dt.allowed_until > strftime('%Y-%m-%d','now'));

-- Escopos de prescritor aplicáveis (por data/jurisdição — filtrar no consumo).
DROP VIEW IF EXISTS v_prescriber_authorization_scope;
CREATE VIEW v_prescriber_authorization_scope AS
SELECT ps.*, r.prescription_type_id, r.controlled_list_id
FROM prescriber_scopes ps
LEFT JOIN prescription_rules r ON r.id = ps.rule_id
WHERE (ps.valid_to IS NULL OR ps.valid_to > strftime('%Y-%m-%d','now'));

-- Conflitos abertos que bloqueiam automação (alimenta manual_review_required).
DROP VIEW IF EXISTS v_regulatory_conflicts_open;
CREATE VIEW v_regulatory_conflicts_open AS
SELECT id, finding_type, severity, description, source_version_id, related_table, related_pk, created_at
FROM regulatory_findings
WHERE status = 'open';

-- -----------------------------------------------------------------------------
-- FTS5 derivado (reconstruível). Indexa o léxico p/ geração de candidatos.
-- Se FTS5 indisponível no ambiente de teste, o loader deve pular esta seção.
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS terminology_fts;
CREATE VIRTUAL TABLE terminology_fts USING fts5(
  concept_id UNINDEXED,
  concept_type UNINDEXED,
  surface_form,
  normalized_form,
  content=''
);

-- Rotina determinística de reconstrução (rodar após import/publish):
--   DELETE FROM terminology_fts;
--   INSERT INTO terminology_fts(concept_id, concept_type, surface_form, normalized_form)
--   SELECT concept_id, concept_type, surface_form, normalized_form
--   FROM v_terminology_lexicon_current;
