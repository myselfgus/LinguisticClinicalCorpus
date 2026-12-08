/**
 * Captura de fontes oficiais (bruto imutável no R2 com sha256) e escrita idempotente na D1.
 * Só escreve nas tabelas do modelo expandido; nunca toca em cid10, dcb, medicamentos.
 */
import { first, sha256Hex, stableId } from "../lib/core";

export const ALLOWED_HOSTS = new Set(["www.gov.br", "dados.anvisa.gov.br", "bvsms.saude.gov.br", "anvisalegis.datalegis.net"]);
export const FORBIDDEN_TABLES = /\b(cid10|dcb|medicamentos)\b\s*(\(|SET|WHERE|VALUES)/i;

export interface Captured {
  sourceDocumentId: string;
  sourceVersionId: string;
  key: string;
  sha256: string;
  bytes: number;
  contentType: string;
  url: string;
  reused: boolean;
}

export async function capture(
  env: Env,
  doc: { id: string; org: string; kind: string; url: string; title: string; identifier?: string; actRef?: string; publishedAt?: string; effectiveAt?: string },
): Promise<Captured> {
  const u = new URL(doc.url);
  if (!ALLOWED_HOSTS.has(u.hostname)) throw new Error(`host não permitido: ${u.hostname}`);
  const res = await fetch(doc.url, { redirect: "follow", headers: { "user-agent": "lcc-ingest/1.0 (+https://lcc.exemplo.dev)" } });
  if (!res.ok) throw new Error(`fonte ${doc.url} respondeu ${res.status}`);
  const finalHost = new URL(res.url || doc.url).hostname;
  if (!ALLOWED_HOSTS.has(finalHost)) throw new Error(`redirecionado para host não permitido: ${finalHost}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > 95 * 1024 * 1024) throw new Error("fonte acima de 95 MB");
  const sha = await sha256Hex(bytes);
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const ext = /pdf/.test(contentType) ? "pdf" : /csv/.test(contentType) || doc.url.endsWith(".csv") ? "csv" : /sheet|excel/.test(contentType) || /\.xlsx/.test(doc.url) ? "xlsx" : /html/.test(contentType) ? "html" : "bin";
  const key = `${env.LCC_PREFIX}${doc.id}/${sha.slice(0, 16)}.${ext}`;
  const db = env.TERMINOLOGY;
  await db.prepare(
    `INSERT OR IGNORE INTO source_documents (id, org, kind, canonical_url, identifier, title) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  ).bind(doc.id, doc.org, doc.kind, doc.url, doc.identifier ?? null, doc.title).run();
  const existing = await first<{ id: string }>(db, "SELECT id FROM source_versions WHERE source_document_id = ?1 AND content_hash = ?2", doc.id, sha);
  if (existing) {
    if (!(await env.SOURCES.head(key))) await env.SOURCES.put(key, bytes, { sha256: sha, httpMetadata: { contentType }, customMetadata: { sha256: sha, url: doc.url } });
    return { sourceDocumentId: doc.id, sourceVersionId: existing.id, key, sha256: sha, bytes: bytes.byteLength, contentType, url: doc.url, reused: true };
  }
  await env.SOURCES.put(key, bytes, { sha256: sha, httpMetadata: { contentType }, customMetadata: { sha256: sha, url: doc.url } });
  const svId = await stableId("sv", doc.id, sha);
  await db.prepare(
    `INSERT OR IGNORE INTO source_versions (id, source_document_id, act_ref, published_at, effective_at, captured_at, content_hash, raw_object_key)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  ).bind(svId, doc.id, doc.actRef ?? null, doc.publishedAt ?? null, doc.effectiveAt ?? null, new Date().toISOString(), sha, key).run();
  return { sourceDocumentId: doc.id, sourceVersionId: svId, key, sha256: sha, bytes: bytes.byteLength, contentType, url: doc.url, reused: false };
}

export async function getRaw(env: Env, key: string): Promise<R2ObjectBody> {
  const o = await env.SOURCES.get(key);
  if (!o) throw new Error(`objeto ${key} ausente no R2`);
  return o;
}

/** Executa em lotes (D1: até ~100 parâmetros por statement; lotes de statements por chamada). */
export async function runBatches(db: D1Database, stmts: D1PreparedStatement[], size = 400): Promise<number> {
  let n = 0;
  for (let i = 0; i < stmts.length; i += size) {
    const chunk = stmts.slice(i, i + size);
    const r = await db.batch(chunk);
    n += r.reduce((acc, x) => acc + (x.meta?.changes ?? 0), 0);
  }
  return n;
}

export async function startRun(env: Env, sourceVersionId: string | null, key: string, notes: string): Promise<string> {
  const id = await stableId("run", key);
  await env.TERMINOLOGY.prepare(
    `INSERT INTO ingestion_runs (id, source_version_id, started_at, status, idempotency_key, notes) VALUES (?1, ?2, ?3, 'running', ?4, ?5)
     ON CONFLICT(id) DO UPDATE SET status='running', started_at=excluded.started_at, notes=excluded.notes`,
  ).bind(id, sourceVersionId, new Date().toISOString(), key, notes).run();
  return id;
}

export async function finishRun(env: Env, id: string, status: "ok" | "failed" | "blocked", read: number, written: number, notes?: string): Promise<void> {
  await env.TERMINOLOGY.prepare(
    `UPDATE ingestion_runs SET finished_at = ?2, status = ?3, rows_read = ?4, rows_written = ?5, notes = coalesce(?6, notes) WHERE id = ?1`,
  ).bind(id, new Date().toISOString(), status, read, written, notes ?? null).run();
}

/** Asserção + evidência literal (quote) — exigida para todo conteúdo. */
export async function assertionStatements(
  db: D1Database,
  a: { key: string; kind: string; method: string; confidence?: number | null; sourceVersionId: string; locator?: string | null; quote: string; validFrom?: string | null },
): Promise<{ id: string; stmts: D1PreparedStatement[] }> {
  const id = await stableId("as", a.kind, a.key);
  const evId = await stableId("ae", id, a.sourceVersionId, a.locator ?? "");
  return {
    id,
    stmts: [
      db.prepare(
        `INSERT OR IGNORE INTO assertions (id, statement_kind, extraction_method, extraction_confidence, review_status, valid_from) VALUES (?1, ?2, ?3, ?4, 'draft', ?5)`,
      ).bind(id, a.kind, a.method, a.confidence ?? null, a.validFrom ?? null),
      db.prepare(
        `INSERT OR IGNORE INTO assertion_evidence (id, assertion_id, source_version_id, locator, quote, weight) VALUES (?1, ?2, ?3, ?4, ?5, 'primary')`,
      ).bind(evId, id, a.sourceVersionId, a.locator ?? null, a.quote.slice(0, 2000)),
    ],
  };
}
