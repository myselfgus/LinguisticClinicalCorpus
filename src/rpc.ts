/**
 * LccRPC — entrypoint worker-to-worker. Consumidores (WSM, WTM, WSK…) declaram:
 *   { "binding": "LCC", "service": "lcc", "entrypoint": "LccRPC" }
 * Todas as consultas de domínio passam pelos agentes de domínio (actor-actor, com auditoria).
 * `checkTerminology/searchTerminology/getTerminology` mantêm o contrato exato do clinical-terminology-sync.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { callDomain, DOMAIN_NAMESPACES, type DomainKey } from "./agents/domain";
import type { LccAgent } from "./agents/coordinator";
import { cts } from "./domains/linguistic";
import { stats } from "./domains/clinical";
import { linguisticStats } from "./domains/linguistic";
import type { Envelope } from "./lib/core";
import type { IngestParams } from "./ingest/workflow";

type Row = Record<string, unknown>;

export async function coordinator(env: Env, patientId?: string | null): Promise<DurableObjectStub<LccAgent>> {
  const name = patientId ? String(patientId).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80) || "geral" : "geral";
  return getAgentByName<Env, LccAgent>(env.LccAgent as unknown as DurableObjectNamespace<LccAgent>, name);
}

export async function lccStatus(env: Env): Promise<Row> {
  const [clinical, ling, sync] = await Promise.allSettled([stats(env), linguisticStats(env), cts(env).status()]);
  return {
    service: "lcc",
    environment: env.ENVIRONMENT,
    clinical_terminology: clinical.status === "fulfilled" ? clinical.value : { error: String(clinical.reason) },
    linguistic_reference: ling.status === "fulfilled" ? ling.value : { error: String(ling.reason) },
    clinical_terminology_sync: sync.status === "fulfilled" ? sync.value : { error: String(sync.reason) },
    agents: Object.keys(DOMAIN_NAMESPACES),
    models: { primary: `google-vertex-ai/${env.GEMINI_MODEL} via gateway ${env.GEMINI_GATEWAY}`, fast: env.GEMINI_FAST_MODEL, fallback: env.FALLBACK_MODEL, decision: "@cf/cloudflare/clef", extraction: "@cf/cloudflare/clairic" },
  };
}

export class LccRPC extends WorkerEntrypoint<Env> {
  async status(): Promise<Row> { return lccStatus(this.env); }

  // ---- CID-10
  async cidVerificar(code: string): Promise<Envelope<Row>> { return callDomain(this.env, "cid", "verificar", { code }); }
  async cidBuscar(query: string, limit?: number): Promise<Envelope<Row>> { return callDomain(this.env, "cid", "buscar", { query, limit }); }
  async cidCorroborar(code: string): Promise<Envelope<Row>> { return callDomain(this.env, "cid", "corroborar", { code }); }

  // ---- medicamentos / princípios
  async medicamentoVerificar(nome: string): Promise<Envelope<Row>> { return callDomain(this.env, "medicamento", "verificar", { nome }); }
  async medicamentoBuscar(query: string, limit?: number): Promise<Envelope<Row>> { return callDomain(this.env, "medicamento", "buscar", { query, limit }); }
  async principioAtivo(nome: string): Promise<Envelope<Row>> { return callDomain(this.env, "principio_ativo", "verificar", { nome }); }
  async lexicoTerminologico(termo: string): Promise<Envelope<Row>> { return callDomain(this.env, "principio_ativo", "lexico", { termo }); }

  // ---- posologia / interações / fatos
  async posologiaGet(args: { principio: string; cid?: string; populacao?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "posologia", "obter", args); }
  async posologiaConferir(args: { principio: string; dose_mg_dia: number; cid?: string; populacao?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "posologia", "conferir", args); }
  async interacoesGet(args: { principio: string; com?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "interacao", "obter", args); }
  async interacoesPares(principios: string[]): Promise<Envelope<Row>> { return callDomain(this.env, "interacao", "pares", { principios }); }
  async fatosGet(args: { principio: string; tipo?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "interacao", "fatos", args); }

  // ---- normas / protocolos
  async normasGet(args: { principio?: string; lista?: string; tipo_receita?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "norma", "obter", args); }
  async normasProduto(nome: string): Promise<Envelope<Row>> { return callDomain(this.env, "norma", "produto", { nome }); }
  async protocolosGet(args: { cid?: string; condicao?: string; principio?: string }): Promise<Envelope<Row>> { return callDomain(this.env, "protocolo", "obter", args); }

  // ---- linguística (todos os métodos do linguistic-reference)
  async linguistica(method: string, args: Row = {}): Promise<Envelope<Row>> { return callDomain(this.env, "linguistica", method, args); }
  async linguisticaLexico(termo: string, idioma = "pt"): Promise<Envelope<Row>> { return callDomain(this.env, "linguistica", "lexico", { termo, idioma }); }
  async linguisticaEquivalentes(termo: string, idioma = "pt", para?: string[]): Promise<Envelope<Row>> { return callDomain(this.env, "linguistica", "equivalentes", { termo, idioma, para }); }

  // ---- genérico
  /** Verifica um termo num domínio: cid10 | medicamento | dcb | principio_ativo. */
  async verificar(args: { term: string; domain: "cid10" | "medicamento" | "dcb" | "principio_ativo" }): Promise<Envelope<Row>> {
    switch (args.domain) {
      case "cid10": return /^[A-Za-z]\d{2}/.test(args.term.trim()) ? this.cidVerificar(args.term) : this.cidBuscar(args.term, 10);
      case "medicamento": return this.medicamentoVerificar(args.term);
      case "dcb":
      case "principio_ativo": return this.principioAtivo(args.term);
      default: throw new TypeError(`domínio inválido: ${String(args.domain)}`);
    }
  }
  /** Chamada direta a um agente de domínio (actor-actor). */
  async agent(domain: DomainKey, method: string, args: Row = {}): Promise<Envelope<Row>> { return callDomain(this.env, domain, method, args); }

  // ---- contrato clinical-terminology-sync (compatível)
  async checkTerminology(input: { term: string; domains?: ("dcb" | "medicamento" | "cid10")[] }): Promise<Row> { return cts(this.env).checkTerminology(input); }
  async searchTerminology(input: { query: string; domains?: ("dcb" | "medicamento" | "cid10")[]; limit?: number }): Promise<Row> { return cts(this.env).searchTerminology(input); }
  async getTerminology(input: { domain: "dcb" | "medicamento" | "cid10"; id: string }): Promise<Row> { return cts(this.env).getTerminology(input); }

  // ---- coordenador (LLM) e memória por paciente
  async perguntar(pergunta: string, patientId?: string, sessionId?: string): Promise<Row> {
    return (await coordinator(this.env, patientId)).perguntar(pergunta, { sessionId });
  }
  async verificarDocumento(texto: string, patientId?: string): Promise<Row> {
    return (await coordinator(this.env, patientId)).verificarDocumento(texto);
  }
  async memoriaLembrar(patientId: string, conteudo: string, sessionId?: string): Promise<Row> {
    return (await coordinator(this.env, patientId)).lembrar(conteudo, sessionId);
  }
  async memoriaRecordar(patientId: string, pergunta: string): Promise<Row> {
    return (await coordinator(this.env, patientId)).recordar(pergunta);
  }

  // ---- ingestão
  async ingestaoIniciar(params: IngestParams = {}): Promise<Row> {
    const inst = await this.env.INGEST.create({ params });
    return { id: inst.id, status: await inst.status() };
  }
  async ingestaoStatus(id: string): Promise<Row> {
    const inst = await this.env.INGEST.get(id);
    return { id, ...(await inst.status()) } as Row;
  }
}
