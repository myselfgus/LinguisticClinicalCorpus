/**
 * LccAgent — coordenador. Uma instância por paciente (nome = patientId) ou "geral".
 * - Roteia perguntas com Clef (decisão tipada) e extrai argumentos com Gemini (gateway voither → Vertex);
 *   dose/unidade/intervalo de texto livre com Clairic (extração tipada), mg/dia calculado no código.
 * - Despacha aos agentes de domínio (actor-actor) e compõe a resposta só com o que a base devolveu.
 * - Agent Memory por paciente (perfil `paciente-<id>`): lembra consultas e recupera contexto.
 * - Verificação de documento: extrai menções (CID, medicamento, princípio, dose) e confere cada uma.
 */
import { Agent } from "agents";
import { z } from "zod";
import { callDomain, type DomainKey } from "./domain";
import { clef, doseDiariaMg, generateAnswer, generateStructured } from "../lib/model";
import { traceAgent } from "../lib/tracing";
import { normalizeCid, type Envelope } from "../lib/core";
import { rankCandidatos, semAcento } from "../lib/candidatos";

type Row = Record<string, unknown>;

export function profileName(patientId?: string | null): string | null {
  if (!patientId) return null;
  const clean = String(patientId).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return clean ? `paciente-${clean}` : null;
}

const ROUTES: Record<string, { domain: DomainKey; method: string; desc: string }> = {
  cid_verificar: { domain: "cid", method: "verificar", desc: "Conferir se um código CID-10 existe e o que significa" },
  cid_buscar: { domain: "cid", method: "buscar", desc: "Encontrar o código CID-10 de um diagnóstico descrito em palavras" },
  medicamento: { domain: "medicamento", method: "verificar", desc: "Conferir nome comercial de medicamento, registro Anvisa, fabricante" },
  principio_ativo: { domain: "principio_ativo", method: "verificar", desc: "Conferir princípio ativo / DCB / substância" },
  posologia: { domain: "posologia", method: "obter", desc: "Dose, posologia, titulação, dose máxima de um princípio ativo" },
  posologia_conferir: { domain: "posologia", method: "conferir", desc: "Conferir se uma dose diária em mg está dentro da faixa" },
  interacoes: { domain: "interacao", method: "obter", desc: "Interações medicamentosas de um princípio ativo" },
  fatos: { domain: "interacao", method: "fatos", desc: "Contraindicações, advertências, reações adversas, mecanismo" },
  normas: { domain: "norma", method: "obter", desc: "Receituário, lista de controle especial (Portaria 344/RDC), regras de prescrição" },
  protocolos: { domain: "protocolo", method: "obter", desc: "Protocolo clínico (PCDT), tratamento preconizado para um CID/condição" },
  linguistica: { domain: "linguistica", method: "lexico", desc: "Palavra, léxico, sinônimos, sentido, idioma, corpus linguístico" },
  referencias: { domain: "linguistica", method: "referencias", desc: "Referências e frameworks de análise de linguagem/discurso" },
};

const ArgsSchema = z.object({
  codigo_cid: z.string().nullable().describe("Código CID-10 citado, ex.: F32.1"),
  termo: z.string().nullable().describe("Termo principal: nome de diagnóstico, medicamento, substância ou palavra"),
  principio: z.string().nullable().describe("Princípio ativo (DCB) citado"),
  dose_mg_dia: z.number().nullable().describe("Dose diária em mg, se citada"),
  populacao: z.string().nullable().describe("População: adulto, pediátrico, idoso, gestante"),
  lista: z.string().nullable().describe("Lista de controle especial, ex.: B1, C1"),
  idioma: z.string().nullable().describe("Tag de idioma para consultas linguísticas, ex.: pt, en"),
});

const MentionsSchema = z.object({
  mencoes: z.array(z.object({
    tipo: z.enum(["cid", "diagnostico", "medicamento", "principio_ativo", "posologia"]),
    texto_literal: z.string().describe("Trecho exatamente como aparece no documento"),
    valor: z.string().describe("Código CID, nome do medicamento ou do princípio ativo"),
    dose_mg_dia: z.number().nullable().describe("Dose diária total em mg quando o trecho permitir calcular"),
    principio: z.string().nullable().describe("Só para posologia: nome do medicamento ou princípio ativo a que a dose se refere"),
  })),
});

export class LccAgent extends Agent<Env> {
  async onStart(): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS historico (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, tipo TEXT NOT NULL,
      entrada TEXT NOT NULL, rota TEXT, verdict TEXT, modelo TEXT)`;
  }

  private get patientId(): string | null {
    return this.name && this.name !== "geral" ? this.name : null;
  }

  private async memoryProfile() {
    const name = profileName(this.patientId);
    return name ? this.env.MEMORY.getProfile(name) : null;
  }

  /** Chamada direta a um domínio (actor-actor exposto ao RPC/MCP). */
  async agent(domain: DomainKey, method: string, args: Row = {}): Promise<Envelope<Row>> {
    return callDomain(this.env, domain, method, args);
  }

  // ---------------------------------------------------------------- memória por paciente
  async lembrar(conteudo: string, sessionId?: string): Promise<Row> {
    const p = await this.memoryProfile();
    if (!p) return { ok: false, reason: "patientId obrigatório para memória" };
    const m = await p.remember({ content: conteudo, sessionId: sessionId ?? null });
    return { ok: true, memory: m as unknown as Row };
  }

  async recordar(pergunta: string): Promise<Row> {
    const p = await this.memoryProfile();
    if (!p) return { ok: false, reason: "patientId obrigatório para memória" };
    const r = await p.recall(pergunta, { responseLength: "medium", thinkingLevel: "medium" });
    return { ok: true, count: r.count, answer: r.answer, candidates: r.candidates as unknown as Row[] };
  }

  async resumoMemoria(): Promise<Row> {
    const p = await this.memoryProfile();
    if (!p) return { ok: false, reason: "patientId obrigatório para memória" };
    return { ok: true, summary: (await p.getSummary()) as unknown as Row };
  }

  // ---------------------------------------------------------------- pergunta livre
  async perguntar(pergunta: string, opts: { sessionId?: string } = {}): Promise<Row> {
    return traceAgent("LccAgent", this.name, opts.sessionId, "perguntar", async () => {
    if (!pergunta?.trim()) throw new TypeError("pergunta obrigatória");
    const criteria = Object.fromEntries(Object.entries(ROUTES).map(([k, v]) => [k, v.desc]));
    let rota = "";
    let confianca: number | undefined;
    try {
      const ans = await clef(this.env, pergunta, {
        rota: { type: "choice", instructions: "Qual consulta à base terminológica responde esta pergunta?", criteria },
      });
      rota = String(ans.rota?.choice ?? "");
      confianca = ans.rota?.confidence as number | undefined;
    } catch (e) {
      console.error(JSON.stringify({ msg: "clef_failed", error: String(e).slice(0, 300) }));
    }
    const args = await generateStructured(this.env, {
      tier: "flash",
      schema: ArgsSchema,
      system: "Extraia da pergunta somente os valores citados literalmente. Use null para o que não foi citado. Não invente.",
      prompt: pergunta,
      maxOutputTokens: 800,
    });
    if (!ROUTES[rota]) rota = guessRoute(args.value);
    const route = ROUTES[rota];
    const a = args.value;
    if (rota === "posologia_conferir") a.dose_mg_dia = await this.doseDoTrecho(pergunta, a.dose_mg_dia);
    const callArgs: Row = {
      code: a.codigo_cid, codigo: a.codigo_cid, query: a.termo, termo: a.termo, nome: a.principio ?? a.termo,
      principio: a.principio ?? a.termo, dose_mg_dia: a.dose_mg_dia, populacao: a.populacao, lista: a.lista,
      cid: a.codigo_cid, condicao: a.termo, idioma: a.idioma ?? "pt",
    };
    const resultado = await callDomain(this.env, route.domain, route.method, callArgs);

    let memoria: Row | null = null;
    const profile = await this.memoryProfile();
    if (profile) {
      try {
        const r = await profile.recall(pergunta, { responseLength: "short" });
        if (r.count) memoria = { answer: r.answer, count: r.count };
      } catch (e) { console.error(JSON.stringify({ msg: "memory_recall_failed", error: String(e).slice(0, 200) })); }
    }

    const composicao = await generateAnswer(this.env, {
      system:
        "Você é o LCC, serviço de consulta terminológica oficial. Responda em português, de forma objetiva, usando SOMENTE o JSON de resultado da base. " +
        "Informe o veredito (resolved, not_found, manual_review_required, operational_error) e cite as fontes/trechos quando houver. " +
        "Se o veredito não for resolved, diga o que falta. Nunca complete com conhecimento próprio.",
      prompt: JSON.stringify({ pergunta, rota, resultado, memoria_do_paciente: memoria }).slice(0, 120_000),
    });

    if (profile) {
      try {
        await profile.ingest(
          [{ role: "user", content: pergunta }, { role: "assistant", content: composicao.value.slice(0, 8000) }],
          { sessionId: opts.sessionId ?? null } as never,
        );
      } catch (e) { console.error(JSON.stringify({ msg: "memory_ingest_failed", error: String(e).slice(0, 200) })); }
    }
    this.sql`INSERT INTO historico (at, tipo, entrada, rota, verdict, modelo) VALUES (${new Date().toISOString()}, 'pergunta', ${pergunta.slice(0, 2000)}, ${rota}, ${resultado.verdict}, ${composicao.model})`;
    return {
      resposta: composicao.value,
      rota, confianca_rota: confianca, argumentos: a, resultado,
      modelos: { extracao: args.model, resposta: composicao.model },
      memoria_usada: !!memoria,
    };
    });
  }

  // ---------------------------------------------------------------- verificação de documento
  async verificarDocumento(texto: string): Promise<Row> {
    return traceAgent("LccAgent", this.name, null, "verificarDocumento", async () => {
    if (!texto?.trim()) throw new TypeError("texto obrigatório");
    let mencoes: z.infer<typeof MentionsSchema>["mencoes"] = [];
    let modelo = "regex";
    let erroModelo: string | undefined;
    try {
      const r = await generateStructured(this.env, {
        schema: MentionsSchema,
        system:
          "Liste cada menção a código CID-10, diagnóstico, medicamento (nome comercial), princípio ativo e posologia presente no texto. " +
          "texto_literal deve ser cópia exata do trecho. Em posologia, principio é o medicamento ou princípio ativo daquela dose. Não infira menções ausentes.",
        prompt: texto.slice(0, 60_000),
      });
      modelo = r.model;
      // Só aceita menções cujo trecho existe literalmente no documento.
      mencoes = r.value.mencoes.filter((m) => texto.includes(m.texto_literal));
    } catch (e) {
      erroModelo = e instanceof Error ? e.message : String(e);
    }
    // CIDs por padrão textual sempre entram (determinístico).
    for (const m of texto.matchAll(/\b([A-TV-Z]\d{2}(?:\.\d{1,2})?)\b/g)) {
      if (!mencoes.some((x) => x.tipo === "cid" && normalizeCid(x.valor) === normalizeCid(m[1]))) {
        mencoes.push({ tipo: "cid", texto_literal: m[1], valor: m[1], dose_mg_dia: null, principio: null });
      }
    }
    const itens: Row[] = [];
    let ultimoFarmaco: string | null = null;
    for (const m of mencoes.slice(0, 60)) {
      if (m.tipo === "medicamento" || m.tipo === "principio_ativo") ultimoFarmaco = m.valor;
      let r: Envelope<Row>;
      switch (m.tipo) {
        case "cid": r = await callDomain(this.env, "cid", "verificar", { code: m.valor }); break;
        case "diagnostico": r = await callDomain(this.env, "cid", "buscar", { query: m.valor, limit: 5 }); break;
        case "medicamento": r = await callDomain(this.env, "medicamento", "verificar", { nome: m.valor }); break;
        case "principio_ativo": r = await callDomain(this.env, "principio_ativo", "verificar", { nome: m.valor }); break;
        case "posologia":
          m.dose_mg_dia = await this.doseDoTrecho(m.texto_literal, m.dose_mg_dia);
          m.principio = await this.principioDaDose(m.principio ?? ultimoFarmaco ?? m.valor);
          r = m.dose_mg_dia
            ? await callDomain(this.env, "posologia", "conferir", { principio: m.principio, dose_mg_dia: m.dose_mg_dia })
            : await callDomain(this.env, "posologia", "obter", { principio: m.principio });
          break;
      }
      itens.push({ ...m, verdict: r.verdict, resultado: r });
    }
    // Princípios citados no próprio documento ajudam a achar o nome comercial certo (ex.: "vilazodona (Ymee)" → AYMEE).
    const principiosDoDoc: Row[] = itens
      .filter((i) => i.tipo === "principio_ativo" && i.verdict === "resolved")
      .flatMap((i) => (((i.resultado as Row).value as Row | undefined)?.produtos_com_o_principio as Row[] | undefined ?? [])
        .map((x) => ({ nome: x.nome_produto, principio: i.valor, origem: "principio_no_documento", minimo: 0.5 })));
    for (const i of itens) Object.assign(i, await this.enriquecer(String(i.tipo), String(i.valor), i.resultado as Envelope<Row>, principiosDoDoc));
    const resumo = itens.reduce<Record<string, number>>((acc, i) => { acc[String(i.verdict)] = (acc[String(i.verdict)] ?? 0) + 1; return acc; }, {});
    this.sql`INSERT INTO historico (at, tipo, entrada, rota, verdict, modelo) VALUES (${new Date().toISOString()}, 'documento', ${texto.slice(0, 500)}, 'verificar_documento', ${JSON.stringify(resumo)}, ${modelo})`;
    return { itens, resumo, modelo_extracao: modelo, erro_modelo: erroModelo };
    });
  }

  /**
   * Para o agente que gerou o documento corrigir e cumprir a norma: por medicamento/princípio,
   * a lista de controle e o tipo de receita exigido; por nome não encontrado, candidatos da base Anvisa.
   */
  private async enriquecer(tipo: string, valor: string, r: Envelope<Row>, principiosDoDoc: Row[] = []): Promise<Row> {
    const out: Row = {};
    try {
      if (tipo === "medicamento" || tipo === "principio_ativo") {
        if (r.verdict === "resolved") {
          const n = tipo === "medicamento"
            ? await callDomain(this.env, "norma", "produto", { nome: valor })
            : await callDomain(this.env, "norma", "obter", { principio: valor });
          out.norma = resumoNorma(n);
        }
        if (tipo === "medicamento" && r.verdict !== "resolved") {
          const proprios = (((r as unknown as Row).candidates as Row[] | undefined) ?? [])
            .map((x) => ({ nome: x.nome_produto, principio: x.principio_ativo }));
          const prefixo = semAcento(valor).slice(0, 3);
          let porPrefixo: Row[] = [];
          if (prefixo.length >= 3) {
            const b = await callDomain(this.env, "medicamento", "buscar", { query: prefixo, limit: 50 });
            porPrefixo = (b.results ?? []).map((x) => ({ nome: (x as Row).nome_produto, principio: (x as Row).principio_ativo }));
          }
          out.candidatos = rankCandidatos(valor, [...proprios, ...principiosDoDoc, ...porPrefixo]);
        }
      }
    } catch (e) {
      out.erro_enriquecimento = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    }
    return out;
  }

  /** A dose se refere a um nome comercial ou a um princípio; posologia é por princípio ativo. */
  private async principioDaDose(alvo: string): Promise<string> {
    try {
      const r = await callDomain(this.env, "medicamento", "verificar", { nome: alvo });
      const p = (r.value as Row | undefined)?.principios_ativos;
      if (r.verdict === "resolved" && Array.isArray(p) && p.length === 1) return String(p[0]);
    } catch { /* mantém o alvo */ }
    return alvo;
  }

  /** Dose diária do trecho por Clairic; mantém o valor do Gemini se o Clairic falhar ou não determinar. */
  private async doseDoTrecho(trecho: string, fallback: number | null): Promise<number | null> {
    try {
      return (await doseDiariaMg(this.env, trecho)) ?? fallback;
    } catch (e) {
      console.error(JSON.stringify({ msg: "clairic_failed", error: String(e).slice(0, 300) }));
      return fallback;
    }
  }

  async historico(limit = 50): Promise<Row[]> {
    const n = Math.min(Math.max(1, Number(limit) || 50), 500);
    return this.sql<Row>`SELECT * FROM historico ORDER BY id DESC LIMIT ${n}`;
  }
}

function guessRoute(a: z.infer<typeof ArgsSchema>): string {
  if (a.dose_mg_dia && (a.principio || a.termo)) return "posologia_conferir";
  if (a.codigo_cid) return "cid_verificar";
  if (a.lista) return "normas";
  if (a.principio) return "principio_ativo";
  return "cid_buscar";
}


/** Resumo da norma de prescrição para quem escreve a receita: listas, tipo de receita e fonte. */
export function resumoNorma(n: Envelope<Row>): Row {
  const regras: Row[] = [];
  const listas = new Set<string>();
  const coletar = (v: unknown) => {
    const value = (v ?? {}) as Row;
    for (const c of (value.controle_especial as Row[] | undefined) ?? []) listas.add(`${c.lista} — ${c.lista_nome}${c.substancia ? ` (${c.substancia})` : ""}`);
    for (const r of (value.regras as Row[] | undefined) ?? []) {
      regras.push({ lista: r.lista, tipo_receita: r.tipo_receita, tipo_receita_nome: r.tipo_receita_nome, fonte: ((r.evidence as Row[] | undefined)?.[0]?.act_ref) ?? null, revisao: r.review_status });
    }
  };
  coletar(n.value);
  for (const p of (n.results as Row[] | undefined) ?? []) coletar(((p as Row).normas as Row | undefined)?.value);
  return {
    verdict: n.verdict,
    controle_especial: [...listas],
    receituario: regras.length ? regras : listas.size ? "lista de controle sem regra estruturada na base" : "sem controle especial na base (receita simples)",
    ...(n.reason ? { reason: n.reason } : {}),
  };
}

