/**
 * Integração com os dois workers publicados:
 * - LR  → linguistic-reference / LinguisticReferenceRPC (todos os métodos);
 * - CTS → clinical-terminology-sync / ClinicalTerminologyWorker (status, search, check, get).
 * Além do RPC, o LCC lê diretamente a D1 linguistic-reference (binding DB, somente leitura)
 * para consultas que o RPC não expõe (contagens, lookup por prefixo).
 */
import { all, clampLimit, first, guard, list, normalizeTerm, notFound, resolved, type Envelope } from "../lib/core";

type Row = Record<string, unknown>;

export interface LinguisticReferenceRPC {
  frameworks(): Promise<Row[]>;
  framework(id: string): Promise<Row | null>;
  searchReferences(a: { query: string; framework?: string | null; limit?: number }): Promise<{ results: Row[]; scope: string; validation_status: string }>;
  evidence(a: { dimension: string }): Promise<Row>;
  instrumentItems(a: { after?: string; limit?: number }): Promise<{ results: Row[]; next_cursor: string | null; instrument: string }>;
  provenance(a: { document: string }): Promise<Row | null>;
  health(): Promise<Row>;
  lookup(a: { text: string; lang: string; limit?: number; after?: number }): Promise<{ results: Row[]; next_cursor: number | null; match: string; interpretation: string }>;
  concept(a: { id: string; lang: string; limit?: number; after?: number }): Promise<{ results: Row[]; next_cursor: number | null }>;
  listSources(a?: { dimension?: string | null; limit?: number; after?: string }): Promise<{ results: Row[]; next_cursor: string | null }>;
  getSource(id: string): Promise<Row | null>;
  coverage(): Promise<Row[]>;
  sentences(a: { release: string; limit?: number; after?: number }): Promise<{ results: Row[]; next_cursor: number | null }>;
  annotations(a: { release: string; project: string; graph?: string | null; limit?: number; after?: number }): Promise<{ results: Row[]; next_cursor: number | null; interpretation: string }>;
  metrics(dimension: string): Promise<Row[]>;
  getArtifact(id: string): Promise<{ metadata: Row; body: ReadableStream } | null>;
  clinicalCode(code: string): Promise<{ results: Row[] }>;
}

export interface ClinicalTerminologyRPC {
  status(): Promise<Row>;
  searchTerminology(a: { query: string; domains?: string[]; limit?: number }): Promise<Row>;
  checkTerminology(a: { term: string; domains?: string[] }): Promise<Row>;
  getTerminology(a: { domain: string; id: string }): Promise<Row>;
}

export const lr = (env: Env) => env.LR as unknown as LinguisticReferenceRPC;
export const cts = (env: Env) => env.CTS as unknown as ClinicalTerminologyRPC;

const LANG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export async function lexico(env: Env, input: { termo: string; idioma?: string; limit?: number; after?: number }): Promise<Envelope<Row>> {
  return guard("lexico", input, async () => {
    const lang = input?.idioma || "pt";
    if (!LANG.test(lang)) throw new TypeError("idioma deve ser tag BCP-47 (ex.: pt, en)");
    const r = await lr(env).lookup({ text: String(input?.termo ?? ""), lang, limit: clampLimit(input.limit, 20, 100), after: input.after ?? 0 });
    const conceitos = [...new Set(r.results.map((x) => String(x.concept_id)).filter(Boolean))];
    return list("lexico", input, r.results, {
      coverage: `${r.match}; ${r.interpretation}`,
      provenance: { worker: "linguistic-reference", method: "lookup", next_cursor: r.next_cursor, conceitos },
    });
  });
}

export async function conceito(env: Env, input: { id: string; idioma?: string; limit?: number; after?: number }): Promise<Envelope<Row>> {
  return guard("conceito", input, async () => {
    const r = await lr(env).concept({ id: input.id, lang: input.idioma || "pt", limit: clampLimit(input.limit, 50, 100), after: input.after ?? 0 });
    return list("conceito", input, r.results, { provenance: { worker: "linguistic-reference", method: "concept", next_cursor: r.next_cursor } });
  });
}

/** Termo em um idioma → sinônimos (mesmo synset) em outros idiomas. */
export async function equivalentes(env: Env, input: { termo: string; idioma?: string; para?: string[] }): Promise<Envelope<Row>> {
  return guard("equivalentes", input, async () => {
    const lang = input?.idioma || "pt";
    const hits = await lr(env).lookup({ text: input.termo, lang, limit: 20 });
    const synsets = [...new Set(hits.results.map((h) => String(h.concept_id)).filter((c) => /^pwn30:\d{8}-[nvars]$/.test(c)))].slice(0, 8);
    if (!synsets.length) return notFound("equivalentes", input, "Termo não encontrado no léxico.") as Envelope<Row>;
    const targets = (input.para?.length ? input.para : ["pt", "en", "es"]).filter((l) => LANG.test(l)).slice(0, 6);
    const out: Row[] = [];
    for (const s of synsets) {
      const per: Record<string, string[]> = {};
      for (const t of targets) {
        const r = await lr(env).concept({ id: s, lang: t, limit: 30 });
        per[t] = [...new Set(r.results.map((x) => String(x.lemma)))];
      }
      out.push({ synset: s, lemas: per });
    }
    return list("equivalentes", input, out, { provenance: { worker: "linguistic-reference", methods: ["lookup", "concept"] } });
  });
}

export async function referencias(env: Env, input: { query: string; framework?: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("referencias", input, async () => {
    const r = await lr(env).searchReferences({ query: input.query, framework: input.framework ?? null, limit: clampLimit(input.limit, 10, 20) });
    return list("referencias", input, r.results, { coverage: `${r.scope}; ${r.validation_status}` });
  });
}

export async function frameworks(env: Env, input: { id?: string }): Promise<Envelope<Row>> {
  return guard("frameworks", input, async () => {
    if (input?.id) {
      const f = await lr(env).framework(input.id);
      return f ? resolved("frameworks", input, f) : (notFound("frameworks", input) as Envelope<Row>);
    }
    return list("frameworks", input, await lr(env).frameworks());
  });
}

export async function evidencia(env: Env, input: { dimensao: string }): Promise<Envelope<Row>> {
  return guard("evidencia", input, async () => resolved("evidencia", input, await lr(env).evidence({ dimension: input.dimensao })));
}

export async function corpus(env: Env, input: { release?: string; limit?: number; after?: number }): Promise<Envelope<Row>> {
  return guard("corpus", input, async () => {
    if (!input?.release) {
      const releases = await all(env.DB, "SELECT DISTINCT release_id FROM corpus_sentence");
      return list("corpus", input, releases, { reason: "Informe release para obter sentenças." });
    }
    const r = await lr(env).sentences({ release: input.release, limit: clampLimit(input.limit, 10, 20), after: input.after ?? 0 });
    return list("corpus", input, r.results, { provenance: { next_cursor: r.next_cursor } });
  });
}

export async function anotacoes(env: Env, input: { release?: string; projeto?: string; grafo?: string; limit?: number; after?: number }): Promise<Envelope<Row>> {
  return guard("anotacoes", input, async () => {
    if (!input?.release || !input?.projeto) {
      const pairs = await all(env.DB, "SELECT DISTINCT release_id, project FROM annotation_record");
      return list("anotacoes", input, pairs, { reason: "Informe release e projeto." });
    }
    const r = await lr(env).annotations({ release: input.release, project: input.projeto, graph: input.grafo ?? null, limit: clampLimit(input.limit, 10, 20), after: input.after ?? 0 });
    return list("anotacoes", input, r.results, { coverage: r.interpretation, provenance: { next_cursor: r.next_cursor } });
  });
}

export async function itens(env: Env, input: { after?: string; limit?: number }): Promise<Envelope<Row>> {
  return guard("itens_instrumento", input, async () => {
    const r = await lr(env).instrumentItems({ after: input?.after ?? "", limit: clampLimit(input?.limit, 50, 100) });
    return list("itens_instrumento", input, r.results, { coverage: r.instrument, provenance: { next_cursor: r.next_cursor } });
  });
}

export async function fontes(env: Env, input: { id?: string; dimensao?: string; limit?: number; after?: string }): Promise<Envelope<Row>> {
  return guard("fontes", input, async () => {
    if (input?.id) {
      const s = await lr(env).getSource(input.id);
      return s ? resolved("fontes", input, s) : (notFound("fontes", input) as Envelope<Row>);
    }
    const r = await lr(env).listSources({ dimension: input?.dimensao ?? null, limit: clampLimit(input?.limit, 100, 100), after: input?.after ?? "" });
    return list("fontes", input, r.results, { provenance: { next_cursor: r.next_cursor } });
  });
}

export async function cobertura(env: Env): Promise<Envelope<Row>> {
  return guard("cobertura", {}, async () => list("cobertura", {}, await lr(env).coverage()));
}

export async function metricas(env: Env, input: { dimensao: string }): Promise<Envelope<Row>> {
  return guard("metricas", input, async () => list("metricas", input, await lr(env).metrics(input.dimensao)));
}

export async function proveniencia(env: Env, input: { documento: string }): Promise<Envelope<Row>> {
  return guard("proveniencia", input, async () => {
    const p = await lr(env).provenance({ document: input.documento });
    return p ? resolved("proveniencia", input, p) : (notFound("proveniencia", input) as Envelope<Row>);
  });
}

export async function artefato(env: Env, input: { id: string }): Promise<Envelope<Row>> {
  return guard("artefato", input, async () => {
    const a = await lr(env).getArtifact(input.id);
    if (!a) return notFound("artefato", input) as Envelope<Row>;
    await a.body.cancel();
    return resolved("artefato", input, a.metadata, { reason: "Metadados; o conteúdo bruto fica no R2 SOURCES." });
  });
}

/** CID pelo linguistic-reference (mesma tabela cid10, outro caminho) — usado como corroboração. */
export async function cidViaLinguistic(env: Env, code: string): Promise<Row[]> {
  const r = await lr(env).clinicalCode(code);
  return r.results ?? [];
}

export async function linguisticStats(env: Env): Promise<Row> {
  const h = await lr(env).health();
  const counts = await first(
    env.DB,
    `SELECT (SELECT count(*) FROM source) AS source, (SELECT count(*) FROM release) AS release, (SELECT count(*) FROM artifact) AS artifact,
            (SELECT max(id) FROM lexical_entry) AS lexical_entry_max_id, (SELECT max(id) FROM corpus_sentence) AS corpus_sentence_max_id`,
  );
  return { rpc: h, counts };
}

export function normalizeForLookup(t: string): string {
  return normalizeTerm(t);
}
