-- =============================================================================
-- 0001_governance_provenance.sql  (Domínio A — compartilhado bulário + receituários)
-- Eixo de proveniência, versionamento e publicação por release atômico.
-- Habilita o envelope de citação do contrato de aterramento (§1).
-- Timestamps ISO-8601 em TEXT. Identificadores como TEXT. FKs habilitadas.
-- =============================================================================

-- Vocabulários abertos (extensibilidade §4 do ERD): validados por tabela-domínio,
-- não por enum rígido de coluna. Novas linhas estendem sem migration de coluna.
CREATE TABLE IF NOT EXISTS vocab_source_kind (
  code TEXT PRIMARY KEY,          -- lei, decreto, RDC, IN, portaria, bula, PCDT, Rename, consolidacao, noticia_oficial, oms, literatura
  description TEXT NOT NULL
);
INSERT OR IGNORE INTO vocab_source_kind(code,description) VALUES
  ('lei','lei federal (Planalto/DOU)'),
  ('decreto','decreto'),
  ('RDC','Resolução da Diretoria Colegiada da Anvisa'),
  ('IN','Instrução Normativa'),
  ('portaria','portaria'),
  ('consolidacao','texto consolidado (ex.: AnvisaLegis)'),
  ('bula','bula de paciente/profissional (Bulário Eletrônico)'),
  ('PCDT','Protocolo Clínico e Diretriz Terapêutica'),
  ('Rename','Relação Nacional de Medicamentos Essenciais'),
  ('noticia_oficial','notícia/comunicado oficial (cronograma/estado operacional)'),
  ('oms','Organização Mundial da Saúde'),
  ('literatura','literatura científica primária/diretriz reconhecida');
CREATE TABLE IF NOT EXISTS vocab_review_status (
  code TEXT PRIMARY KEY,          -- draft, reviewed, published, superseded, rejected
  description TEXT NOT NULL
);
INSERT OR IGNORE INTO vocab_review_status(code,description) VALUES
  ('draft','extraído por automação, não revisado'),
  ('reviewed','revisado por ao menos um papel exigido'),
  ('published','em release publicado e vigente'),
  ('superseded','substituído por versão posterior'),
  ('rejected','recusado em revisão');

-- Documento-fonte (identidade estável da fonte oficial).
CREATE TABLE IF NOT EXISTS source_documents (
  id            TEXT PRIMARY KEY,
  org           TEXT NOT NULL,                 -- Anvisa, Ministério da Saúde, Planalto, OMS...
  kind          TEXT NOT NULL REFERENCES vocab_source_kind(code),
  canonical_url TEXT NOT NULL,
  identifier    TEXT,                          -- número/sigla do ato quando aplicável
  title         TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_srcdoc_org_kind ON source_documents(org, kind);

-- Versão imutável de um documento-fonte (captura datada + hash). Idempotência de captura.
CREATE TABLE IF NOT EXISTS source_versions (
  id                 TEXT PRIMARY KEY,
  source_document_id TEXT NOT NULL REFERENCES source_documents(id),
  act_ref            TEXT,                     -- "RDC nº 1.036/2026"
  published_at       TEXT,                     -- publicação no DOU
  effective_at       TEXT,                     -- início de vigência
  captured_at        TEXT NOT NULL,            -- quando foi baixada
  content_hash       TEXT NOT NULL,            -- sha256 do bruto
  raw_object_key     TEXT,                     -- chave no R2 (bruto imutável); NULL no build local
  consolidation_note TEXT,
  UNIQUE(source_document_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_srcver_doc ON source_versions(source_document_id);

-- Execução de carga (reprodutibilidade + métricas).
CREATE TABLE IF NOT EXISTS ingestion_runs (
  id                TEXT PRIMARY KEY,
  source_version_id TEXT REFERENCES source_versions(id),
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  status            TEXT NOT NULL DEFAULT 'running',  -- running, ok, failed, blocked
  rows_read         INTEGER DEFAULT 0,
  rows_written      INTEGER DEFAULT 0,
  idempotency_key   TEXT UNIQUE,               -- source_version_id + record_key + content_hash (único)
  notes             TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_srcver ON ingestion_runs(source_version_id);

-- Release ATÔMICO entre TODOS os domínios (P0.5). Um release publica identidade,
-- clínica, regulação e léxico juntos; uma consulta nunca mistura releases.
CREATE TABLE IF NOT EXISTS data_releases (
  id            TEXT PRIMARY KEY,
  label         TEXT,                          -- rótulo humano (ex.: "2026-07 corte inicial")
  status        TEXT NOT NULL DEFAULT 'candidate',  -- candidate, published, rolled_back, superseded
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  published_at  TEXT,
  superseded_by TEXT REFERENCES data_releases(id),
  notes         TEXT,
  CHECK (status IN ('candidate','published','rolled_back','superseded'))
);

-- Manifesto do release: o que cada release publica, por domínio/tabela (P0.5).
-- Torna a publicação auditável e o rollback preciso.
CREATE TABLE IF NOT EXISTS release_manifest (
  id          TEXT PRIMARY KEY,
  release_id  TEXT NOT NULL REFERENCES data_releases(id),
  domain      TEXT NOT NULL,                   -- identity, clinical, regulatory, lexicon
  fact_table  TEXT NOT NULL,
  item_count  INTEGER NOT NULL DEFAULT 0,
  UNIQUE(release_id, domain, fact_table)
);
CREATE INDEX IF NOT EXISTS idx_manifest_rel ON release_manifest(release_id);

-- Ponteiro ÚNICO do release publicado corrente (singleton id=1). Troca atômica.
CREATE TABLE IF NOT EXISTS current_release_pointer (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  release_id TEXT NOT NULL REFERENCES data_releases(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- =============================================================================
-- CAMADA DE ASSERÇÕES (P0.1) — substitui fact_provenance polimórfico.
-- Integridade referencial REAL: cada linha de conteúdo (B–F) carrega assertion_id
-- (FK). A asserção liga-se a UMA OU MAIS fontes via assertion_evidence (citations[]).
-- Sem asserção publicada => a linha não sai pelas views. Confiança decomposta
-- (extraction_confidence + evidence_grade + review_decision).
-- =============================================================================
CREATE TABLE IF NOT EXISTS assertions (
  id                  TEXT PRIMARY KEY,
  statement_kind      TEXT NOT NULL,           -- indication, dosing, classification, prescription_rule, alias, market_status...
  extraction_method   TEXT NOT NULL,           -- manual, parser:<name>, llm_assisted+review
  extraction_confidence REAL,                  -- 0..1 do parser/extração (NÃO certeza clínica)
  evidence_grade      TEXT,                    -- A/B/C ou high/moderate/low (força da evidência)
  review_status       TEXT NOT NULL DEFAULT 'draft' REFERENCES vocab_review_status(code),
  review_decision     TEXT,                    -- approve, reject, request_changes (última decisão)
  release_id          TEXT REFERENCES data_releases(id),
  valid_from          TEXT,
  valid_to            TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_assert_release ON assertions(release_id);
CREATE INDEX IF NOT EXISTS idx_assert_status  ON assertions(review_status);

-- Evidência de uma asserção: N fontes por fato (uma regra combina RDC + adendo + portaria).
CREATE TABLE IF NOT EXISTS assertion_evidence (
  id                TEXT PRIMARY KEY,
  assertion_id      TEXT NOT NULL REFERENCES assertions(id),
  source_version_id TEXT NOT NULL REFERENCES source_versions(id),
  locator           TEXT,                      -- "art. 2º", "Anexo I", "pág. 4", seção
  quote             TEXT,                      -- trecho de sustentação (curto)
  weight            TEXT,                      -- primary, supporting, corroborating
  UNIQUE(assertion_id, source_version_id, locator)
);
CREATE INDEX IF NOT EXISTS idx_ae_assert ON assertion_evidence(assertion_id);
CREATE INDEX IF NOT EXISTS idx_ae_srcver ON assertion_evidence(source_version_id);

-- Evento de revisão: aponta para a ASSERÇÃO (FK real, não polimórfico).
CREATE TABLE IF NOT EXISTS review_events (
  id            TEXT PRIMARY KEY,
  assertion_id  TEXT NOT NULL REFERENCES assertions(id),
  reviewer_id   TEXT NOT NULL,
  reviewer_role TEXT NOT NULL,                 -- pharmacist, psychiatrist, legal_regulatory
  decision      TEXT NOT NULL,                 -- approve, reject, request_changes
  release_id    TEXT REFERENCES data_releases(id),
  package_hash  TEXT,
  comment       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (decision IN ('approve','reject','request_changes'))
);
CREATE INDEX IF NOT EXISTS idx_review_assert ON review_events(assertion_id);

-- Achados regulatórios: conflitos/lacunas/anomalias que EXIGEM revisão humana.
-- Alimenta o verdict manual_review_required (contrato §3) e v_regulatory_conflicts_open.
CREATE TABLE IF NOT EXISTS regulatory_findings (
  id                TEXT PRIMARY KEY,
  finding_type      TEXT NOT NULL,             -- conflict, gap, source_anomaly, ambiguous_classification, unstructured_adendum
  severity          TEXT NOT NULL DEFAULT 'block', -- block, warn
  description       TEXT NOT NULL,
  source_version_id TEXT REFERENCES source_versions(id),
  related_table     TEXT,
  related_pk        TEXT,
  status            TEXT NOT NULL DEFAULT 'open',  -- open, resolved, wont_fix
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  resolved_at       TEXT,
  CHECK (severity IN ('block','warn')),
  CHECK (status IN ('open','resolved','wont_fix'))
);
CREATE INDEX IF NOT EXISTS idx_finding_status ON regulatory_findings(status, severity);
