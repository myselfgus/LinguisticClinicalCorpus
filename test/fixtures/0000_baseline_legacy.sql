-- =============================================================================
-- 0000_baseline_legacy.sql
-- Baseline CONGELADO do D1 clinical-terminology (auditado 2026-07-19).
-- Reproduz o schema remoto EXATO das 3 tabelas existentes, sem recriar dados.
-- REQ-002: dcb, medicamentos e cid10 permanecem intactas.
-- Idempotente (CREATE TABLE IF NOT EXISTS). Compatível com SQLite/D1.
--
-- Fonte do schema: audit/clinical-terminology/schema-remote.sql (REST export --no-data).
-- NOTA: a tabela interna _cf_KV (Cloudflare) NÃO é recriada aqui — é gerenciada
--       pela plataforma D1 e não faz parte do modelo de dados da aplicação.
-- =============================================================================

-- Princípios ativos / DCB (12.700 linhas em produção). Sem PRIMARY KEY (rowid table).
CREATE TABLE IF NOT EXISTS dcb (
  numero     TEXT,
  nome       TEXT NOT NULL,
  nome_norm  TEXT NOT NULL,
  cas        TEXT,
  situacao   TEXT
);
CREATE INDEX IF NOT EXISTS idx_dcb_norm ON dcb(nome_norm);

-- Medicamentos regularizados (43.303 linhas). Sem PRIMARY KEY (rowid table).
CREATE TABLE IF NOT EXISTS medicamentos (
  registro           TEXT,
  nome_produto       TEXT NOT NULL,
  nome_norm          TEXT NOT NULL,
  principio_ativo    TEXT,
  principio_norm     TEXT,
  empresa            TEXT,
  situacao           TEXT,
  classe_terapeutica TEXT,
  data_registro      TEXT
);
CREATE INDEX IF NOT EXISTS idx_med_nome      ON medicamentos(nome_norm);
CREATE INDEX IF NOT EXISTS idx_med_principio ON medicamentos(principio_norm);

-- CID-10 (14.233 linhas). PK = codigo.
CREATE TABLE IF NOT EXISTS cid10 (
  codigo         TEXT PRIMARY KEY,
  descricao      TEXT NOT NULL,
  descricao_norm TEXT NOT NULL,
  categoria      TEXT,
  eh_categoria   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cid10_norm ON cid10(descricao_norm);

-- Fim de 0000. As tabelas acima são a camada de confirmação de existência
-- (concept_type dcb/medicamento/cid10) consumida pela IA e pela futura união
-- com o léxico terminológico (ver 0006).
