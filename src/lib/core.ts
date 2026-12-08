/**
 * Base comum do LCC: normalização (idêntica à do clinical-terminology-sync),
 * envelope de veredito e acesso a D1.
 */

/** Mesma normalização do clinical-terminology-sync (src/lib/text.ts publicado). */
export function normalizeTerm(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Mark}+/gu, "")
    .toLocaleLowerCase("pt-BR")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

/** Código CID-10 como gravado em `cid10.codigo` (com ponto, maiúsculo). */
export function normalizeCid(code: string): string {
  const c = code.trim().toUpperCase().replace(/\s+/g, "");
  const m = /^([A-Z])(\d{2})\.?(\d{1,2})?$/.exec(c);
  if (!m) return c;
  return m[3] ? `${m[1]}${m[2]}.${m[3]}` : `${m[1]}${m[2]}`;
}

export type Verdict = "resolved" | "not_found" | "manual_review_required" | "operational_error";

export interface Envelope<T = unknown> {
  verdict: Verdict;
  domain: string;
  query: unknown;
  value?: T;
  results?: T[];
  candidates?: T[];
  reason?: string;
  coverage?: string;
  provenance?: unknown;
}

export function resolved<T>(domain: string, query: unknown, value: T, extra: Partial<Envelope<T>> = {}): Envelope<T> {
  return { verdict: "resolved", domain, query, value, ...extra };
}
export function list<T>(domain: string, query: unknown, results: T[], extra: Partial<Envelope<T>> = {}): Envelope<T> {
  return results.length
    ? { verdict: "resolved", domain, query, results, ...extra }
    : { verdict: "not_found", domain, query, reason: "Nenhum registro encontrado na base.", ...extra };
}
export function notFound(domain: string, query: unknown, reason = "Nenhum registro encontrado na base."): Envelope {
  return { verdict: "not_found", domain, query, reason };
}
export function ambiguous<T>(domain: string, query: unknown, candidates: T[], reason: string): Envelope<T> {
  return { verdict: "manual_review_required", domain, query, candidates, reason };
}
export function opError(domain: string, query: unknown, error: unknown): Envelope {
  return {
    verdict: "operational_error",
    domain,
    query,
    reason: (error instanceof Error ? error.message : String(error)).slice(0, 400),
  };
}

/** Executa e devolve `operational_error` em vez de lançar. */
export async function guard<T>(domain: string, query: unknown, fn: () => Promise<Envelope<T>>): Promise<Envelope<T>> {
  try {
    return await fn();
  } catch (e) {
    console.error(JSON.stringify({ msg: "lcc_query_failed", domain, error: String(e).slice(0, 300) }));
    return opError(domain, query, e) as Envelope<T>;
  }
}

export async function all<T = Record<string, unknown>>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...binds).all<T>()).results;
}
export async function first<T = Record<string, unknown>>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...binds).first<T>();
}

/** Tabela existe? (as tabelas do modelo expandido entram por migration). */
const tableCache = new Map<string, boolean>();
export async function hasTable(db: D1Database, name: string): Promise<boolean> {
  const cached = tableCache.get(name);
  if (cached) return true;
  const row = await first(db, "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?1", name);
  const ok = !!row;
  if (ok) tableCache.set(name, true);
  return ok;
}

export function escapeLike(value: string): string {
  return `${value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

export function clampLimit(v: unknown, def = 10, max = 50): number {
  const n = Number(v ?? def);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : def;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** Id determinístico (idempotência de ingestão). */
export async function stableId(prefix: string, ...parts: string[]): Promise<string> {
  return `${prefix}_${(await sha256Hex(parts.join("␟"))).slice(0, 32)}`;
}
