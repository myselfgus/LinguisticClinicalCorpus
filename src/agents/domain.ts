/**
 * Agentes de domínio (Agents SDK, um Durable Object por domínio).
 * São determinísticos: respondem direto da base, sem motor LLM.
 * Conversam entre si (actor-actor) por stub RPC via getAgentByName.
 * Cada consulta fica registrada no SQLite do próprio agente (auditoria).
 */
import { Agent, getAgentByName } from "agents";
import * as C from "../domains/clinical";
import * as L from "../domains/linguistic";
import type { Envelope } from "../lib/core";
import { traceAgent } from "../lib/tracing";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;

export const DOMAIN_NAMESPACES = {
  cid: "CidAgent",
  medicamento: "MedicamentoAgent",
  principio_ativo: "PrincipioAtivoAgent",
  posologia: "PosologiaAgent",
  interacao: "InteracaoAgent",
  norma: "NormaAgent",
  protocolo: "ProtocoloAgent",
  linguistica: "LinguisticAgent",
} as const;
export type DomainKey = keyof typeof DOMAIN_NAMESPACES;

/** Instância compartilhada de cada agente de domínio. */
export const DOMAIN_INSTANCE = "lcc";

export async function peer<T extends DomainAgent>(env: Env, domain: DomainKey): Promise<DurableObjectStub<T>> {
  const ns = env[DOMAIN_NAMESPACES[domain]] as unknown as DurableObjectNamespace<T>;
  return getAgentByName<Env, T>(ns, DOMAIN_INSTANCE);
}

/** Chamada genérica actor-actor: domínio + método + args. */
export async function callDomain(env: Env, domain: DomainKey, method: string, args: Args = {}): Promise<Envelope<Row>> {
  if (!(domain in DOMAIN_NAMESPACES)) throw new TypeError(`domínio desconhecido: ${domain}`);
  const stub = (await peer(env, domain)) as unknown as { call(method: string, args: Args): Promise<Envelope<Row>> };
  return stub.call(method, args);
}

export abstract class DomainAgent extends Agent<Env> {
  /** Métodos que este agente expõe pelo `call`. */
  protected abstract readonly methods: Record<string, (args: Args) => Promise<Envelope<Row>>>;
  abstract readonly domain: DomainKey;

  async onStart(): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS consultas (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, method TEXT NOT NULL,
      args TEXT NOT NULL, verdict TEXT NOT NULL, ms INTEGER NOT NULL)`;
  }

  /** Ponto de entrada actor-actor. */
  async call(method: string, args: Args = {}): Promise<Envelope<Row>> {
    return traceAgent(this.constructor.name || `DomainAgent ${this.domain}`, this.name, null, method, async () => {
    const fn = this.methods[method];
    if (!fn) {
      return { verdict: "operational_error", domain: this.domain, query: { method, args }, reason: `Método ${method} não existe em ${this.domain}. Disponíveis: ${Object.keys(this.methods).join(", ")}` };
    }
    const t0 = Date.now();
    const out = await fn(args ?? {});
    try {
      this.sql`INSERT INTO consultas (at, method, args, verdict, ms) VALUES (${new Date().toISOString()}, ${method}, ${JSON.stringify(args).slice(0, 2000)}, ${out.verdict}, ${Date.now() - t0})`;
    } catch (e) {
      console.error(JSON.stringify({ msg: "audit_failed", domain: this.domain, error: String(e) }));
    }
    return out;
    });
  }

  async describe(): Promise<{ domain: string; methods: string[] }> {
    return { domain: this.domain, methods: Object.keys(this.methods) };
  }

  async auditoria(limit = 50): Promise<Row[]> {
    const n = Math.min(Math.max(1, Number(limit) || 50), 500);
    return this.sql<Row>`SELECT * FROM consultas ORDER BY id DESC LIMIT ${n}`;
  }
}

const s = (v: unknown) => (v == null ? undefined : String(v));
const n = (v: unknown) => (v == null ? undefined : Number(v));

export class CidAgent extends DomainAgent {
  readonly domain = "cid" as const;
  protected readonly methods = {
    verificar: (a: Args) => C.cidCheck(this.env, { code: String(a.code ?? a.codigo ?? "") }),
    buscar: (a: Args) => C.cidSearch(this.env, { query: String(a.query ?? a.termo ?? ""), limit: n(a.limit) }),
    /** Confere pelos três caminhos publicados: D1 direta, clinical-terminology-sync e linguistic-reference. */
    corroborar: async (a: Args) => {
      const code = String(a.code ?? a.codigo ?? "");
      const [direct, sync, ling] = await Promise.allSettled([
        C.cidCheck(this.env, { code }),
        L.cts(this.env).checkTerminology({ term: code, domains: ["cid10"] }),
        L.cidViaLinguistic(this.env, code.toUpperCase()),
      ]);
      const d = direct.status === "fulfilled" ? direct.value : null;
      return {
        verdict: d?.verdict ?? "operational_error",
        domain: "cid10",
        query: { code },
        value: {
          d1: d,
          clinical_terminology_sync: sync.status === "fulfilled" ? sync.value : { error: String(sync.reason) },
          linguistic_reference: ling.status === "fulfilled" ? ling.value : { error: String(ling.reason) },
        },
      } as Envelope<Row>;
    },
  };
}

export class MedicamentoAgent extends DomainAgent {
  readonly domain = "medicamento" as const;
  protected readonly methods = {
    verificar: (a: Args) => C.medicamentoCheck(this.env, { nome: String(a.nome ?? a.term ?? ""), limit: n(a.limit) }),
    buscar: (a: Args) => C.medicamentoSearch(this.env, { query: String(a.query ?? a.nome ?? ""), limit: n(a.limit) }),
    sync: async (a: Args) => ({ verdict: "resolved", domain: "medicamento", query: a, value: await L.cts(this.env).checkTerminology({ term: String(a.nome ?? ""), domains: ["medicamento", "dcb"] }) }) as Envelope<Row>,
  };
}

export class PrincipioAtivoAgent extends DomainAgent {
  readonly domain = "principio_ativo" as const;
  protected readonly methods = {
    verificar: (a: Args) => C.principioAtivo(this.env, { nome: String(a.nome ?? a.principio ?? "") }),
    lexico: (a: Args) => C.lexicon(this.env, { termo: String(a.termo ?? a.nome ?? ""), limit: n(a.limit) }),
  };
}

export class PosologiaAgent extends DomainAgent {
  readonly domain = "posologia" as const;
  protected readonly methods = {
    obter: (a: Args) => C.posologia(this.env, { principio: String(a.principio ?? ""), cid: s(a.cid), populacao: s(a.populacao) }),
    conferir: async (a: Args) => {
      // Actor-actor: valida o CID com o CidAgent antes de conferir a dose.
      if (a.cid) {
        const cid = await callDomain(this.env, "cid", "verificar", { code: a.cid });
        if (cid.verdict !== "resolved") return { ...cid, domain: "posologia_conferencia", reason: `CID informado não confere: ${cid.reason ?? cid.verdict}` };
      }
      return C.posologiaConferir(this.env, { principio: String(a.principio ?? ""), dose_mg_dia: Number(a.dose_mg_dia), cid: s(a.cid), populacao: s(a.populacao) });
    },
  };
}

export class InteracaoAgent extends DomainAgent {
  readonly domain = "interacao" as const;
  protected readonly methods = {
    obter: (a: Args) => C.interacoes(this.env, { principio: String(a.principio ?? ""), com: s(a.com) }),
    fatos: (a: Args) => C.fatos(this.env, { principio: String(a.principio ?? ""), tipo: s(a.tipo) }),
    /** Pares entre todos os princípios da lista. */
    pares: async (a: Args) => {
      const ps = (Array.isArray(a.principios) ? a.principios : []).map(String).slice(0, 10);
      const out: Row[] = [];
      for (const p of ps) for (const q of ps) if (p !== q) {
        const r = await C.interacoes(this.env, { principio: p, com: q });
        if (r.results?.length) out.push({ principio: p, com: q, verdict: r.verdict, registros: r.results });
      }
      return { verdict: out.length ? "manual_review_required" : "not_found", domain: "interacoes", query: a, results: out, reason: out.length ? "Interações registradas entre princípios da lista." : "Sem interações registradas na base entre os princípios informados." } as Envelope<Row>;
    },
  };
}

export class NormaAgent extends DomainAgent {
  readonly domain = "norma" as const;
  protected readonly methods = {
    obter: (a: Args) => C.normas(this.env, { principio: s(a.principio), lista: s(a.lista), tipo_receita: s(a.tipo_receita) }),
    /** Normas de um produto comercial: pergunta ao MedicamentoAgent os princípios e consulta cada um. */
    produto: async (a: Args) => {
      const med = await callDomain(this.env, "medicamento", "verificar", { nome: a.nome });
      if (med.verdict !== "resolved") return { ...med, domain: "normas" };
      const principios = ((med.value as Row)?.principios_ativos as string[]) ?? [];
      const results: Row[] = [];
      for (const p of principios.slice(0, 6)) results.push({ principio: p, normas: await C.normas(this.env, { principio: p }) });
      const order = ["operational_error", "not_found", "manual_review_required", "resolved"];
      const worst = results.map((r) => String((r.normas as Envelope<Row>).verdict)).sort((x, y) => order.indexOf(x) - order.indexOf(y))[0] ?? "not_found";
      return { verdict: worst, domain: "normas", query: a, results, reason: worst === "resolved" ? undefined : "Ao menos um princípio do produto não tem norma resolvida na base." } as Envelope<Row>;
    },
  };
}

export class ProtocoloAgent extends DomainAgent {
  readonly domain = "protocolo" as const;
  protected readonly methods = {
    obter: (a: Args) => C.protocolos(this.env, { cid: s(a.cid), condicao: s(a.condicao), principio: s(a.principio) }),
  };
}

export class LinguisticAgent extends DomainAgent {
  readonly domain = "linguistica" as const;
  protected readonly methods = {
    lexico: (a: Args) => L.lexico(this.env, { termo: String(a.termo ?? ""), idioma: s(a.idioma), limit: n(a.limit), after: n(a.after) }),
    conceito: (a: Args) => L.conceito(this.env, { id: String(a.id ?? ""), idioma: s(a.idioma), limit: n(a.limit), after: n(a.after) }),
    equivalentes: (a: Args) => L.equivalentes(this.env, { termo: String(a.termo ?? ""), idioma: s(a.idioma), para: Array.isArray(a.para) ? a.para.map(String) : undefined }),
    referencias: (a: Args) => L.referencias(this.env, { query: String(a.query ?? ""), framework: s(a.framework), limit: n(a.limit) }),
    frameworks: (a: Args) => L.frameworks(this.env, { id: s(a.id) }),
    evidencia: (a: Args) => L.evidencia(this.env, { dimensao: String(a.dimensao ?? "") }),
    corpus: (a: Args) => L.corpus(this.env, { release: s(a.release), limit: n(a.limit), after: n(a.after) }),
    anotacoes: (a: Args) => L.anotacoes(this.env, { release: s(a.release), projeto: s(a.projeto), grafo: s(a.grafo), limit: n(a.limit), after: n(a.after) }),
    itens: (a: Args) => L.itens(this.env, { after: s(a.after), limit: n(a.limit) }),
    fontes: (a: Args) => L.fontes(this.env, { id: s(a.id), dimensao: s(a.dimensao), limit: n(a.limit), after: s(a.after) }),
    cobertura: () => L.cobertura(this.env),
    metricas: (a: Args) => L.metricas(this.env, { dimensao: String(a.dimensao ?? "") }),
    proveniencia: (a: Args) => L.proveniencia(this.env, { documento: String(a.documento ?? "") }),
    artefato: (a: Args) => L.artefato(this.env, { id: String(a.id ?? "") }),
  };
}
