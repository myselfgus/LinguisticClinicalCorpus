/**
 * Spans de agente (convenção OpenTelemetry gen_ai) para a aba Agents do painel da Cloudflare.
 * A aba Agents só mostra o que vem em spans invoke_agent / chat / execute_tool; a classe Agent do SDK não cria
 * esses spans sozinha (só a Think cria). Requer observability.traces.enabled = true no wrangler.jsonc.
 *
 *   traceAgent  → um turno do agente (invoke_agent), com nome, id e conversa
 *   traceModel  → uma chamada de modelo (chat), com modelo, provedor e tokens quando houver
 *   traceTool   → uma ferramenta executada (execute_tool)
 */
import { tracing } from "cloudflare:workers";
// @ts-ignore: o módulo vem do nodejs_compat; alguns projetos não têm os tipos de Node.
import { AsyncLocalStorage } from "node:async_hooks";

type Identidade = Record<string, string>;
interface Contexto {
  run<R>(identidade: Identidade, fn: () => R): R;
  getStore(): Identidade | undefined;
}
const contexto = new AsyncLocalStorage() as unknown as Contexto;

const WORKER = "lcc";

async function idDe(instancia: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${WORKER}:${instancia}`));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

function tipoDoErro(e: unknown): string {
  return e instanceof Error ? e.name : "Error";
}

export async function traceAgent<T>(nome: string, instancia: string, conversa: string | null | undefined, operacao: string, fn: () => Promise<T>): Promise<T> {
  const id = await idDe(instancia);
  const identidade: Identidade = { "gen_ai.agent.name": nome, "gen_ai.agent.id": id, "gen_ai.conversation.id": conversa || id };
  return contexto.run(identidade, () =>
    tracing.enterSpan(`invoke_agent ${nome}`, async (span) => {
      span.setAttributes({ ...identidade, "gen_ai.operation.name": "invoke_agent", "agent.operation": operacao });
      try {
        const r = await fn();
        span.setAttribute("agent.status", "complete");
        return r;
      } catch (e) {
        span.setAttribute("error.type", tipoDoErro(e));
        span.setAttribute("agent.status", "error");
        throw e;
      }
    }),
  );
}

export function traceTool<T>(nome: string, fn: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(`execute_tool ${nome}`, async (span) => {
    span.setAttributes({ ...contexto.getStore(), "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": nome });
    try {
      return await fn();
    } catch (e) {
      span.setAttribute("error.type", tipoDoErro(e));
      throw e;
    }
  });
}

export interface Uso {
  entrada?: number | null;
  saida?: number | null;
  raciocinio?: number | null;
}

/** Provedor no formato gen_ai.provider.name a partir do id do modelo. */
export function provedorDe(modelo: string): string {
  if (modelo.startsWith("@cf/")) return "workersai.chat";
  if (/claude/i.test(modelo)) return "gcp.vertex_ai";
  if (/gemini|gemma/i.test(modelo)) return "gcp.gemini";
  if (/grok/i.test(modelo)) return "x_ai";
  if (/gpt|^o\d/i.test(modelo)) return "openai";
  return "outro";
}

/** Chamada de modelo. `uso` lê os tokens do resultado, quando o resultado traz. */
export function traceModel<T>(modelo: string, fn: () => Promise<T>, uso?: (r: T) => Uso | null | undefined): Promise<T> {
  const m = modelo.replace(/^models\//, "");
  return tracing.enterSpan(`chat ${m}`, async (span) => {
    span.setAttributes({ ...contexto.getStore(), "gen_ai.operation.name": "chat", "gen_ai.provider.name": provedorDe(m), "gen_ai.request.model": m });
    try {
      const r = await fn();
      span.setAttribute("gen_ai.response.model", m);
      const u = uso?.(r);
      if (u?.entrada != null) span.setAttribute("gen_ai.usage.input_tokens", u.entrada);
      if (u?.saida != null) span.setAttribute("gen_ai.usage.output_tokens", u.saida);
      if (u?.raciocinio != null) span.setAttribute("gen_ai.usage.reasoning.output_tokens", u.raciocinio);
      return r;
    } catch (e) {
      span.setAttribute("error.type", tipoDoErro(e));
      throw e;
    }
  });
}

/** Mesmas ferramentas, com cada execução num span execute_tool. */
export function rastrearFerramentas<F extends { nome: string; executar: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>(lista: F[]): F[] {
  return lista.map((f) => ({ ...f, executar: (args: Record<string, unknown>) => traceTool(f.nome, () => f.executar(args)) }));
}

/** Tokens de um resultado no formato { usage: { inputTokens, outputTokens, thoughtTokens } }. */
export function usoGemini(r: unknown): Uso | null {
  const u = (r as { usage?: { inputTokens?: number | null; outputTokens?: number | null; thoughtTokens?: number | null } } | null)?.usage;
  return u ? { entrada: u.inputTokens ?? null, saida: u.outputTokens ?? null, raciocinio: u.thoughtTokens ?? null } : null;
}
