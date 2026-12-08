-- =============================================================================
-- 0006_terminology_lexicon.sql  (Domínio F — léxico derivado, subconjunto seguro)
-- Camada enxuta que a IA consulta para correção/confirmação de termos.
-- SEM posologia/interação/bula. Marca continua marca; canônico em metadados.
-- correction_allowed=0 em conflito, ambiguidade, LASA sem regra ou fonte não revisada.
-- =============================================================================

CREATE TABLE IF NOT EXISTS terminology_lexicon (
  id              TEXT PRIMARY KEY,
  concept_id      TEXT NOT NULL REFERENCES concepts(id),  -- FK REAL (P0.2), não string solta
  surface_form    TEXT NOT NULL,
  normalized_form TEXT NOT NULL,
  concept_type    TEXT NOT NULL,          -- ingredient, brand, presentation, diagnosis (espelha concepts)
  source_kind     TEXT,
  assertion_id    TEXT REFERENCES assertions(id),   -- proveniência via camada de asserções (P0.1)
  lasa_flag       INTEGER NOT NULL DEFAULT 0,        -- derivado: concept participa de algum lasa_pairs
  ambiguity_count INTEGER NOT NULL DEFAULT 0,        -- nº de conceitos que a mesma normalized_form atinge
  correction_allowed INTEGER NOT NULL DEFAULT 0,
  review_status   TEXT NOT NULL DEFAULT 'draft' REFERENCES vocab_review_status(code),
  release_id      TEXT REFERENCES data_releases(id),
  valid_from      TEXT,
  valid_to        TEXT
);
CREATE INDEX IF NOT EXISTS idx_lex_norm    ON terminology_lexicon(normalized_form);
CREATE INDEX IF NOT EXISTS idx_lex_type    ON terminology_lexicon(concept_type);
CREATE INDEX IF NOT EXISTS idx_lex_release ON terminology_lexicon(release_id);
CREATE INDEX IF NOT EXISTS idx_lex_concept ON terminology_lexicon(concept_id);

-- Conflitos de alias: quando uma normalized_form aponta para mais de um conceito.
-- Sustenta correction_allowed=0 e o verdict manual_review_required (contrato §3, §6).
CREATE TABLE IF NOT EXISTS lexicon_alias_conflicts (
  id              TEXT PRIMARY KEY,
  normalized_form TEXT NOT NULL,
  concept_id      TEXT NOT NULL REFERENCES concepts(id),   -- um dos conceitos em conflito (FK real)
  release_id      TEXT REFERENCES data_releases(id),
  note            TEXT
);
CREATE INDEX IF NOT EXISTS idx_lexconf_norm ON lexicon_alias_conflicts(normalized_form);
