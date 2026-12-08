-- =============================================================================
-- 0002_identity.sql  (Domínio B — identidade farmacêutica; reutilizado por C, D, E, F)
-- Separa: ingrediente/DCB, sal/base, associação, alias, produto, apresentação,
-- empresa e papel empresarial. REQ-004. Chaves naturais como TEXT (REQ-003).
-- =============================================================================

-- Ingrediente / princípio ativo. Chave natural: dcb_number (texto). Vigência explícita.
CREATE TABLE IF NOT EXISTS drug_ingredients (
  id          TEXT PRIMARY KEY,
  dcb_number  TEXT,                      -- código DCB (texto; pode ser NULL para INN sem DCB)
  name        TEXT NOT NULL,
  name_norm   TEXT NOT NULL,            -- minúsculas sem acento (mesma norm do legado)
  base_moiety TEXT,                     -- ingrediente base quando este é sal/éster/hidrato
  cas         TEXT,
  inn         TEXT,
  atc         TEXT,                     -- código ATC quando licenciado/aplicável
  valid_from  TEXT,
  valid_to    TEXT,
  status      TEXT NOT NULL DEFAULT 'active',   -- active, historical
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (status IN ('active','historical'))
);
CREATE INDEX IF NOT EXISTS idx_ing_norm ON drug_ingredients(name_norm);
CREATE INDEX IF NOT EXISTS idx_ing_dcb  ON drug_ingredients(dcb_number);
CREATE INDEX IF NOT EXISTS idx_ing_atc  ON drug_ingredients(atc);

-- Relação base/sal/éster/hidrato entre ingredientes (equivalência explícita, não textual).
CREATE TABLE IF NOT EXISTS drug_ingredient_relations (
  id             TEXT PRIMARY KEY,
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  base_id        TEXT NOT NULL REFERENCES drug_ingredients(id),
  relation_kind  TEXT NOT NULL,          -- salt, ester, hydrate, isomer, prodrug
  equivalence_factor REAL,               -- fator dose-equivalente quando conhecido
  source_version_id  TEXT REFERENCES source_versions(id),
  CHECK (relation_kind IN ('salt','ester','hydrate','isomer','prodrug')),
  UNIQUE(ingredient_id, base_id, relation_kind)
);

-- Associação (dois ou mais ingredientes num produto).
CREATE TABLE IF NOT EXISTS drug_combinations (
  id             TEXT PRIMARY KEY,
  combination_key TEXT NOT NULL,         -- chave estável da associação
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  ordinal        INTEGER NOT NULL DEFAULT 1,
  quantity       TEXT,
  unit           TEXT,
  UNIQUE(combination_key, ingredient_id)
);

-- Produto comercial. O HISTÓRICO REGULATÓRIO (registro/situação/datas) vive SOMENTE
-- em drug_registrations (0003) — não duplicado aqui (P0 refinamento).
CREATE TABLE IF NOT EXISTS drug_products (
  id                  TEXT PRIMARY KEY,
  brand_name          TEXT NOT NULL,
  brand_norm          TEXT NOT NULL,
  category            TEXT,              -- referencia, generico, similar, biologico, radiofarmaco...
  reference_product_id TEXT REFERENCES drug_products(id),  -- intercambialidade
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_prod_norm ON drug_products(brand_norm);

-- Relação M:N produto–ingrediente (quantidade/unidade/base de equivalência).
CREATE TABLE IF NOT EXISTS drug_product_ingredients (
  id             TEXT PRIMARY KEY,
  product_id     TEXT NOT NULL REFERENCES drug_products(id),
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  quantity       TEXT,
  unit           TEXT,
  equivalence_basis TEXT,               -- base sobre a qual a quantidade é expressa
  UNIQUE(product_id, ingredient_id)
);

-- Apresentação (concentração, forma, via, embalagem). LI/LP nunca fundidas.
CREATE TABLE IF NOT EXISTS drug_presentations (
  id             TEXT PRIMARY KEY,
  product_id     TEXT NOT NULL REFERENCES drug_products(id),
  strength       TEXT,                  -- concentração
  dose_form      TEXT,                  -- comprimido, cápsula, solução, injetável...
  release_kind   TEXT,                  -- immediate, prolonged (nunca fundir)
  route          TEXT,                  -- oral, IV, IM, tópica...
  package_desc   TEXT,
  package_qty    TEXT,
  ean_gtin       TEXT,                  -- identificador complementar (texto)
  audience       TEXT,                  -- adult, pediatric, both
  clinical_excipients TEXT,             -- excipientes com relevância clínica
  valid_from     TEXT,
  valid_to       TEXT
);
CREATE INDEX IF NOT EXISTS idx_pres_product ON drug_presentations(product_id);
CREATE INDEX IF NOT EXISTS idx_pres_ean     ON drug_presentations(ean_gtin);

-- Concentração ESTRUTURADA por apresentação×ingrediente (P0.3). Resolve associações
-- (vários ativos), sal/base, unidades distintas e DENOMINADOR (mg/mL) — o que os adendos
-- regulatórios por concentração exigem. drug_presentations.strength fica só como display.
CREATE TABLE IF NOT EXISTS presentation_ingredient_strength (
  id             TEXT PRIMARY KEY,
  presentation_id TEXT NOT NULL REFERENCES drug_presentations(id),
  ingredient_id  TEXT NOT NULL REFERENCES drug_ingredients(id),
  numerator_value  REAL,                -- ex.: 100
  numerator_unit   TEXT,                -- ex.: mg
  denominator_value REAL,               -- ex.: 1  (NULL = por unidade posológica)
  denominator_unit TEXT,                -- ex.: mL (NULL = por comprimido/cápsula)
  expressed_basis  TEXT,                -- base, salt, ester (sobre o que a quantidade é expressa)
  UNIQUE(presentation_id, ingredient_id, expressed_basis)
);
CREATE INDEX IF NOT EXISTS idx_pis_pres ON presentation_ingredient_strength(presentation_id);
CREATE INDEX IF NOT EXISTS idx_pis_ing  ON presentation_ingredient_strength(ingredient_id);

-- Alias (superfície→normalizado) de ingrediente OU produto, com risco LASA.
-- Base da correção terminológica; conflito explícito quando aponta p/ >1 conceito.
CREATE TABLE IF NOT EXISTS drug_aliases (
  id             TEXT PRIMARY KEY,
  ingredient_id  TEXT REFERENCES drug_ingredients(id),
  product_id     TEXT REFERENCES drug_products(id),
  surface_form   TEXT NOT NULL,
  normalized_form TEXT NOT NULL,
  alias_type     TEXT NOT NULL,         -- dcb, brand, abbreviation, historical, verified_typo, phonetic, tall_man
  lang           TEXT DEFAULT 'pt-BR',
  source_version_id TEXT REFERENCES source_versions(id),
  valid_from     TEXT,
  valid_to       TEXT,
  review_status  TEXT NOT NULL DEFAULT 'draft' REFERENCES vocab_review_status(code),
  -- escopo EXCLUSIVO: um alias aponta para ingrediente XOR produto, nunca ambos (P0 refinamento)
  CHECK ( (ingredient_id IS NOT NULL) <> (product_id IS NOT NULL) )
);
CREATE INDEX IF NOT EXISTS idx_alias_norm ON drug_aliases(normalized_form);
CREATE INDEX IF NOT EXISTS idx_alias_ing  ON drug_aliases(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_alias_prod ON drug_aliases(product_id);

-- Empresa (razão social + CNPJ como chave natural texto).
CREATE TABLE IF NOT EXISTS organizations (
  id         TEXT PRIMARY KEY,
  legal_name TEXT NOT NULL,
  name_norm  TEXT NOT NULL,
  cnpj       TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_org_cnpj ON organizations(cnpj);

-- Papel empresarial temporal sobre um produto (registrante/fabricante/importador/comercializador).
CREATE TABLE IF NOT EXISTS drug_organization_roles (
  id             TEXT PRIMARY KEY,
  product_id     TEXT NOT NULL REFERENCES drug_products(id),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  role           TEXT NOT NULL,         -- registration_holder, manufacturer, contract_manufacturer, importer, distributor
  valid_from     TEXT,
  valid_to       TEXT,
  source_version_id TEXT REFERENCES source_versions(id),
  CHECK (role IN ('registration_holder','manufacturer','contract_manufacturer','importer','distributor'))
);
CREATE INDEX IF NOT EXISTS idx_orgrole_prod ON drug_organization_roles(product_id);

-- =============================================================================
-- CONCEITO CANÔNICO COMPARTILHADO (P0.2) — a âncora referenciável do léxico.
-- Unifica ingrediente, marca(produto), DCB e CID sob um id com FK REAL.
-- terminology_lexicon.concept_id -> concepts.id (não mais string solta "ingredient:x").
-- Cada concept aponta para EXATAMENTE uma entidade de origem (XOR via CHECK).
-- =============================================================================
CREATE TABLE IF NOT EXISTS concepts (
  id            TEXT PRIMARY KEY,
  concept_type  TEXT NOT NULL,             -- ingredient, brand, dcb, cid (vocabulário aberto)
  ingredient_id TEXT REFERENCES drug_ingredients(id),
  product_id    TEXT REFERENCES drug_products(id),
  cid_code      TEXT REFERENCES cid10(codigo),
  display_name  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  -- exatamente uma origem preenchida
  CHECK (
    ( (ingredient_id IS NOT NULL) + (product_id IS NOT NULL) + (cid_code IS NOT NULL) ) = 1
  )
);
CREATE INDEX IF NOT EXISTS idx_concept_type ON concepts(concept_type);
CREATE INDEX IF NOT EXISTS idx_concept_ing  ON concepts(ingredient_id);
CREATE INDEX IF NOT EXISTS idx_concept_prod ON concepts(product_id);
CREATE INDEX IF NOT EXISTS idx_concept_cid  ON concepts(cid_code);

-- LASA como PAR confundível (P0 refinamento), não booleano do termo.
-- O risco depende do par, do contexto e da mitigação.
CREATE TABLE IF NOT EXISTS lasa_pairs (
  id            TEXT PRIMARY KEY,
  concept_a_id  TEXT NOT NULL REFERENCES concepts(id),
  concept_b_id  TEXT NOT NULL REFERENCES concepts(id),
  confusion_kind TEXT,                     -- look_alike, sound_alike, both
  context_note  TEXT,                      -- dose/forma/via em que o risco aparece
  mitigation    TEXT,                      -- tall_man, alerta, bloqueio de autocorreção
  severity      TEXT,                      -- high, moderate, low
  source_version_id TEXT REFERENCES source_versions(id),
  CHECK (concept_a_id <> concept_b_id),
  UNIQUE(concept_a_id, concept_b_id, confusion_kind)
);
CREATE INDEX IF NOT EXISTS idx_lasa_a ON lasa_pairs(concept_a_id);
CREATE INDEX IF NOT EXISTS idx_lasa_b ON lasa_pairs(concept_b_id);
