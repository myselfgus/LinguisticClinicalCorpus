// Motores de modelo do LCC.
// - Gemini (gemini-4-argon / gemini-3.8-flash) pelo AI Gateway "voither", provedor Vertex AI (BYOK do gateway),
//   autenticado pelo binding AI — nenhuma chave no código.
// - Fallback: Workers AI (@cf/zai-org/glm-5.3) pelo mesmo binding.
// - Clef / Clef-flash: modelos de decisão (System One) para roteamento tipado.
// - Clairic: extração tipada (dose/unidade/intervalo) de texto livre; a conta fica no código.
import { createAI } from "agents/models/ai-sdk";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { generateText, Output, type LanguageModel } from "ai";
import type { z } from "zod";
import { traceModel, usoGemini } from "./tracing";

export type ModelTier = "argon" | "flash";

function gatewayAI(env: Env) {
  return createAI({ binding: env.AI, gateway: env.GEMINI_GATEWAY || "voither" });
}

/** Gemini via AI Gateway voither → Vertex AI (publishers/google). */
export function gemini(env: Env, tier: ModelTier = "argon"): LanguageModel {
  // Projeto GCP coberto pela credencial BYOK google-vertex-ai do gateway voither.
  const project = env.VERTEX_PROJECT_ID || "gen-lang-client-0826796855";
  const vertex = createGoogleGenerativeAI({
    apiKey: "cloudflare", // o gateway injeta a credencial BYOK do provedor google-vertex-ai
    baseURL: `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google`,
  });
  const id = tier === "argon" ? env.GEMINI_MODEL || "gemini-4-argon" : env.GEMINI_FAST_MODEL || "gemini-3.8-flash";
  return gatewayAI(env)(vertex(id));
}

/** Workers AI pelo gateway (fallback). */
export function workersModel(env: Env, id?: string): LanguageModel {
  return gatewayAI(env)((id || env.FALLBACK_MODEL || "@cf/zai-org/glm-5.3") as never);
}

export interface ModelRun<T> {
  value: T;
  model: string;
  attempts: { model: string; error?: string }[];
}

function chain(env: Env, tier: ModelTier): { name: string; model: () => LanguageModel }[] {
  const primary = tier === "argon" ? env.GEMINI_MODEL : env.GEMINI_FAST_MODEL;
  const secondary = tier === "argon" ? env.GEMINI_FAST_MODEL : env.GEMINI_MODEL;
  return [
    { name: `google-vertex-ai/${primary}`, model: () => gemini(env, tier) },
    { name: `google-vertex-ai/${secondary}`, model: () => gemini(env, tier === "argon" ? "flash" : "argon") },
    { name: env.FALLBACK_MODEL, model: () => workersModel(env) },
  ];
}

/** Saída estruturada validada por schema, com cadeia Gemini argon → flash → GLM. */
export async function generateStructured<S extends z.ZodType>(
  env: Env,
  opts: { system: string; prompt: string; schema: S; tier?: ModelTier; maxOutputTokens?: number },
): Promise<ModelRun<z.infer<S>>> {
  const attempts: { model: string; error?: string }[] = [];
  for (const step of chain(env, opts.tier ?? "argon")) {
    try {
      const r = await traceModel(step.name, () => generateText({
        model: step.model(),
        system: opts.system,
        prompt: opts.prompt,
        output: Output.object({ schema: opts.schema }),
        maxOutputTokens: opts.maxOutputTokens ?? 16000,
        temperature: 0,
      }), usoGemini);
      attempts.push({ model: step.name });
      return { value: r.output as z.infer<S>, model: step.name, attempts };
    } catch (e) {
      attempts.push({ model: step.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  throw new Error(`Nenhum modelo respondeu: ${JSON.stringify(attempts)}`);
}

/** Texto livre (respostas do coordenador), mesma cadeia. */
export async function generateAnswer(
  env: Env,
  opts: { system: string; prompt: string; tier?: ModelTier },
): Promise<ModelRun<string>> {
  const attempts: { model: string; error?: string }[] = [];
  for (const step of chain(env, opts.tier ?? "argon")) {
    try {
      const r = await traceModel(step.name, () => generateText({ model: step.model(), system: opts.system, prompt: opts.prompt, temperature: 0.1, maxOutputTokens: 8000 }), usoGemini);
      if (!r.text.trim()) throw new Error("resposta vazia");
      attempts.push({ model: step.name });
      return { value: r.text, model: step.name, attempts };
    } catch (e) {
      attempts.push({ model: step.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  throw new Error(`Nenhum modelo respondeu: ${JSON.stringify(attempts)}`);
}

// ---------------- Clef (System One) ----------------
export type ClefQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export interface ClefAnswer {
  noul?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  score?: number;
  [k: string]: unknown;
}

export async function clef(
  env: Env,
  state: unknown,
  questions: Record<string, ClefQuestion>,
  variant: "clef" | "clef-flash" = "clef",
): Promise<Record<string, ClefAnswer>> {
  const run = env.AI.run as unknown as (m: string, i: unknown, o?: unknown) => Promise<{ answers: Record<string, ClefAnswer> }>;
  const r = await run.call(env.AI, `@cf/cloudflare/${variant}`, { model: variant, state, questions }, { gateway: { id: env.GEMINI_GATEWAY || "voither" } });
  return r.answers ?? {};
}

// ---------------- Clairic (extração tipada) ----------------
export type ClairicField =
  | { type: "text"; instructions?: string }
  | { type: "number"; instructions?: string; decimals?: number; unit?: string };

export interface ClairicAnswer {
  type: string;
  value: string | number | null;
  confidence?: number;
  p_null?: number;
  span?: [number, number];
  [k: string]: unknown;
}

export async function clairic(
  env: Env,
  state: string,
  fields: Record<string, ClairicField>,
): Promise<Record<string, ClairicAnswer>> {
  const run = env.AI.run as unknown as (m: string, i: unknown, o?: unknown) => Promise<{ answers: Record<string, ClairicAnswer> }>;
  const r = await run.call(env.AI, "@cf/cloudflare/clairic", { model: "clairic", state, fields }, { gateway: { id: env.GEMINI_GATEWAY || "voither" } });
  return r.answers ?? {};
}

const MG_POR_UNIDADE: Record<string, number> = { mg: 1, g: 1000, mcg: 0.001, "µg": 0.001, ug: 0.001 };
const CLAIRIC_MIN_CONFIDENCE = 0.8;

/**
 * Dose diária em mg a partir de texto livre: Clairic extrai dose, unidade e tomadas/dia;
 * a conta é feita aqui. null quando o trecho não determina algum dos valores.
 */
export async function doseDiariaMg(env: Env, trecho: string): Promise<number | null> {
  const a = await clairic(env, trecho, {
    dose: { type: "number", instructions: "Quantidade de cada tomada, sem a unidade" },
    unidade: { type: "text", instructions: "Unidade de massa da dose (mg, g, mcg)" },
    tomadas_por_dia: {
      type: "number",
      instructions: "Número de tomadas por dia (1 se 1x/dia ou dose diária total; 2 se 12/12h; 3 se 8/8h)",
    },
  });
  const ok = (x?: ClairicAnswer) => x && x.value !== null && (x.confidence ?? 0) >= CLAIRIC_MIN_CONFIDENCE;
  if (!ok(a.dose) || !ok(a.unidade) || !ok(a.tomadas_por_dia)) return null;
  const fator = MG_POR_UNIDADE[String(a.unidade.value).trim().toLowerCase()];
  const dose = Number(a.dose.value);
  const tomadas = Number(a.tomadas_por_dia.value);
  if (!fator || !(dose > 0) || !(tomadas > 0)) return null;
  return Math.round(dose * fator * tomadas * 1000) / 1000;
}
