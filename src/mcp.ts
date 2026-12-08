/**
 * Servidor MCP do LCC em https://lcc.exemplo.dev/mcp (Streamable HTTP, sem estado).
 * Ferramentas delimitadas por domínio; todas devolvem o Envelope com veredito da base.
 */
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callDomain, type DomainKey } from "./agents/domain";
import { coordinator, lccStatus } from "./rpc";

type Row = Record<string, unknown>;

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function out(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  const structured = value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : { value };
  return { content: [{ type: "text" as const, text }], structuredContent: structured };
}

export function buildMcpServer(env: Env): McpServer {
  const server = new McpServer(
    { name: "lcc", version: "1.0.0", title: "LCC — LinguisticClinicalCorpus" },
    {
      instructions:
        "Consulta terminológica oficial: CID-10, medicamentos registrados na Anvisa, princípios ativos (DCB), posologia de PCDT, " +
        "interações e fatos, normas de prescrição (Portaria 344/98 e RDCs), protocolos (PCDT) e referência linguística (léxico OMW, corpora UD, frameworks). " +
        "Toda resposta traz `verdict`: resolved | not_found | manual_review_required | operational_error. Use o veredito; não complete com conhecimento próprio.",
    },
  );
  const d = (domain: DomainKey, method: string) => async (args: Row) => out(await callDomain(env, domain, method, args));

  server.registerTool("lcc_status", { title: "Status do LCC", description: "Contagens reais das bases, estado dos workers integrados e modelos.", inputSchema: z.object({}), annotations: RO },
    async () => out(await lccStatus(env)));

  server.registerTool("lcc_cid_verificar", { title: "Verificar código CID-10", description: "Confere se um código CID-10 existe (ex.: F32.1) e devolve descrição, categoria e subcategorias.", inputSchema: z.object({ code: z.string().min(2).max(8).describe("Código CID-10, com ou sem ponto") }), annotations: RO },
    d("cid", "verificar"));
  server.registerTool("lcc_cid_buscar", { title: "Buscar CID-10 por descrição", description: "Encontra códigos CID-10 a partir de palavras do diagnóstico.", inputSchema: z.object({ query: z.string().min(2).max(200), limit: z.number().int().min(1).max(50).optional() }), annotations: RO },
    d("cid", "buscar"));
  server.registerTool("lcc_cid_corroborar", { title: "Corroborar CID-10 em três fontes", description: "Confere o código na D1, no clinical-terminology-sync e no linguistic-reference.", inputSchema: z.object({ code: z.string().min(2).max(8) }), annotations: RO },
    d("cid", "corroborar"));

  server.registerTool("lcc_medicamento_verificar", { title: "Verificar medicamento", description: "Confere nome comercial: registros Anvisa (ativos/inativos), empresa, princípios ativos, apresentações.", inputSchema: z.object({ nome: z.string().min(2).max(200) }), annotations: RO },
    d("medicamento", "verificar"));
  server.registerTool("lcc_medicamento_buscar", { title: "Buscar medicamentos", description: "Busca medicamentos por prefixo de nome comercial ou princípio ativo.", inputSchema: z.object({ query: z.string().min(2).max(200), limit: z.number().int().min(1).max(100).optional() }), annotations: RO },
    d("medicamento", "buscar"));
  server.registerTool("lcc_principio_ativo", { title: "Princípio ativo (DCB)", description: "Confere princípio ativo na DCB, sais/base, produtos que o contêm e classificação em lista de controle especial.", inputSchema: z.object({ nome: z.string().min(2).max(200) }), annotations: RO },
    d("principio_ativo", "verificar"));
  server.registerTool("lcc_lexico_terminologico", { title: "Léxico terminológico unificado", description: "Resolve um termo em todos os domínios (CID, DCB, medicamento) e aponta ambiguidade.", inputSchema: z.object({ termo: z.string().min(2).max(200), limit: z.number().int().min(1).max(50).optional() }), annotations: RO },
    d("principio_ativo", "lexico"));

  server.registerTool("lcc_posologia", { title: "Posologia", description: "Regimes posológicos de um princípio ativo (PCDT), opcionalmente por CID e população, com trecho literal da fonte.", inputSchema: z.object({ principio: z.string().min(2).max(200), cid: z.string().max(8).optional(), populacao: z.string().max(60).optional() }), annotations: RO },
    d("posologia", "obter"));
  server.registerTool("lcc_posologia_conferir", { title: "Conferir dose diária", description: "Confere se uma dose diária (mg/dia) está dentro dos regimes registrados para o princípio ativo.", inputSchema: z.object({ principio: z.string().min(2).max(200), dose_mg_dia: z.number().positive(), cid: z.string().max(8).optional(), populacao: z.string().max(60).optional() }), annotations: RO },
    d("posologia", "conferir"));
  server.registerTool("lcc_interacoes", { title: "Interações", description: "Interações registradas de um princípio ativo; filtre por `com`.", inputSchema: z.object({ principio: z.string().min(2).max(200), com: z.string().max(200).optional() }), annotations: RO },
    d("interacao", "obter"));
  server.registerTool("lcc_interacoes_pares", { title: "Interações entre vários princípios", description: "Verifica interações registradas entre todos os pares de uma lista de princípios ativos.", inputSchema: z.object({ principios: z.array(z.string().min(2).max(200)).min(2).max(10) }), annotations: RO },
    d("interacao", "pares"));
  server.registerTool("lcc_fatos", { title: "Fatos de bula/protocolo", description: "Contraindicações, advertências, reações adversas, RENAME etc. de um princípio ativo.", inputSchema: z.object({ principio: z.string().min(2).max(200), tipo: z.string().max(40).optional() }), annotations: RO },
    d("interacao", "fatos"));

  server.registerTool("lcc_normas_prescricao", { title: "Normas de prescrição", description: "Lista de controle especial (Portaria 344/98, RDC vigente), tipo de receita, regras, limites, exigências e adendos.", inputSchema: z.object({ principio: z.string().max(200).optional(), lista: z.string().max(4).optional(), tipo_receita: z.string().max(20).optional() }), annotations: RO },
    d("norma", "obter"));
  server.registerTool("lcc_normas_produto", { title: "Normas de um produto comercial", description: "Normas de prescrição de cada princípio ativo de um medicamento pelo nome comercial.", inputSchema: z.object({ nome: z.string().min(2).max(200) }), annotations: RO },
    d("norma", "produto"));
  server.registerTool("lcc_protocolos", { title: "Protocolos clínicos (PCDT)", description: "Fármacos preconizados em PCDT por CID, condição ou princípio ativo.", inputSchema: z.object({ cid: z.string().max(8).optional(), condicao: z.string().max(200).optional(), principio: z.string().max(200).optional() }), annotations: RO },
    d("protocolo", "obter"));

  // Linguística
  server.registerTool("lcc_linguistica_lexico", { title: "Léxico (OMW)", description: "Entradas lexicais exatas de um termo num idioma (tag BCP-47), com synset e fonte.", inputSchema: z.object({ termo: z.string().min(1).max(200), idioma: z.string().max(12).optional(), limit: z.number().int().min(1).max(100).optional(), after: z.number().int().min(0).optional() }), annotations: RO },
    d("linguistica", "lexico"));
  server.registerTool("lcc_linguistica_equivalentes", { title: "Equivalentes entre idiomas", description: "Sinônimos do mesmo synset em outros idiomas.", inputSchema: z.object({ termo: z.string().min(1).max(200), idioma: z.string().max(12).optional(), para: z.array(z.string().max(12)).max(6).optional() }), annotations: RO },
    d("linguistica", "equivalentes"));
  server.registerTool("lcc_linguistica_conceito", { title: "Conceito (synset)", description: "Lemas de um synset pwn30 num idioma.", inputSchema: z.object({ id: z.string().regex(/^pwn30:\d{8}-[nvars]$/), idioma: z.string().max(12).optional(), limit: z.number().int().min(1).max(100).optional(), after: z.number().int().min(0).optional() }), annotations: RO },
    d("linguistica", "conceito"));
  server.registerTool("lcc_linguistica_referencias", { title: "Referências de frameworks", description: "Busca textual nas passagens de referência (vdlp).", inputSchema: z.object({ query: z.string().min(1).max(200), framework: z.string().max(60).optional(), limit: z.number().int().min(1).max(20).optional() }), annotations: RO },
    d("linguistica", "referencias"));
  server.registerTool("lcc_linguistica_frameworks", { title: "Frameworks", description: "Lista frameworks ou detalha um (referências, documentos, construtos).", inputSchema: z.object({ id: z.string().max(60).optional() }), annotations: RO },
    d("linguistica", "frameworks"));
  server.registerTool("lcc_linguistica_evidencia", { title: "Evidência por dimensão", description: "Mapeamentos e afirmações de uma dimensão linguística (syntax, semantics, pragmatics, coherence, ...).", inputSchema: z.object({ dimensao: z.string().min(2).max(60) }), annotations: RO },
    d("linguistica", "evidencia"));
  server.registerTool("lcc_linguistica_corpus", { title: "Corpus (UD)", description: "Sentenças de um treebank UD; sem release lista os disponíveis.", inputSchema: z.object({ release: z.string().max(200).optional(), limit: z.number().int().min(1).max(20).optional(), after: z.number().int().min(0).optional() }), annotations: RO },
    d("linguistica", "corpus"));
  server.registerTool("lcc_linguistica_anotacoes", { title: "Anotações (decomp)", description: "Anotações nativas por release/projeto; sem argumentos lista os pares disponíveis.", inputSchema: z.object({ release: z.string().max(200).optional(), projeto: z.string().max(80).optional(), grafo: z.string().max(200).optional(), limit: z.number().int().min(1).max(20).optional(), after: z.number().int().min(0).optional() }), annotations: RO },
    d("linguistica", "anotacoes"));
  server.registerTool("lcc_linguistica_itens", { title: "Itens de instrumento (IPIP)", description: "Itens do pool IPIP com paginação.", inputSchema: z.object({ after: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }), annotations: RO },
    d("linguistica", "itens"));
  server.registerTool("lcc_linguistica_fontes", { title: "Fontes linguísticas", description: "Catálogo de fontes, ou uma fonte com releases e artefatos.", inputSchema: z.object({ id: z.string().max(200).optional(), dimensao: z.string().max(60).optional(), limit: z.number().int().min(1).max(100).optional(), after: z.string().max(200).optional() }), annotations: RO },
    d("linguistica", "fontes"));
  server.registerTool("lcc_linguistica_cobertura", { title: "Cobertura por dimensão", description: "Fontes e releases prontos por dimensão.", inputSchema: z.object({}), annotations: RO },
    d("linguistica", "cobertura"));

  // Coordenador, documento e memória por paciente
  server.registerTool("lcc_verificar_documento", { title: "Verificar documento", description: "Extrai menções a CID, medicamentos, princípios e doses de um texto e confere cada uma na base.", inputSchema: z.object({ texto: z.string().min(5).max(60000), patientId: z.string().max(80).optional() }), annotations: { ...RO, openWorldHint: false } },
    async ({ texto, patientId }) => out(await (await coordinator(env, patientId)).verificarDocumento(texto)));
  server.registerTool("lcc_perguntar", { title: "Perguntar ao LCC", description: "Pergunta livre: roteada (Clef) ao agente de domínio, respondida só com o resultado da base. Com patientId usa a memória do paciente.", inputSchema: z.object({ pergunta: z.string().min(3).max(4000), patientId: z.string().max(80).optional(), sessionId: z.string().max(80).optional() }), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    async ({ pergunta, patientId, sessionId }) => out(await (await coordinator(env, patientId)).perguntar(pergunta, { sessionId })));
  server.registerTool("lcc_memoria_lembrar", { title: "Memória do paciente: lembrar", description: "Guarda um fato na memória do paciente (Agent Memory, perfil por paciente).", inputSchema: z.object({ patientId: z.string().min(1).max(80), conteudo: z.string().min(1).max(8000), sessionId: z.string().max(80).optional() }), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    async ({ patientId, conteudo, sessionId }) => out(await (await coordinator(env, patientId)).lembrar(conteudo, sessionId)));
  server.registerTool("lcc_memoria_recordar", { title: "Memória do paciente: recordar", description: "Recupera da memória do paciente o que responde à pergunta.", inputSchema: z.object({ patientId: z.string().min(1).max(80), pergunta: z.string().min(2).max(2000) }), annotations: RO },
    async ({ patientId, pergunta }) => out(await (await coordinator(env, patientId)).recordar(pergunta)));

  // Ingestão
  server.registerTool("lcc_ingestao_iniciar", { title: "Iniciar ingestão", description: "Dispara o workflow de ingestão das fontes oficiais (identidade, medicamentos, cmed, controlados, lexico, pcdt, rename).", inputSchema: z.object({ fontes: z.array(z.enum(["identidade", "medicamentos", "cmed", "controlados", "lexico", "pcdt", "rename"])).optional(), pcdt: z.object({ letras: z.array(z.string().max(1)).optional(), slugs: z.array(z.string().max(120)).optional(), limite: z.number().int().min(1).max(500).optional() }).optional() }), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    async (params) => { const inst = await env.INGEST.create({ params }); return out({ id: inst.id, status: await inst.status() }); });
  server.registerTool("lcc_ingestao_status", { title: "Status da ingestão", description: "Estado de uma instância do workflow de ingestão.", inputSchema: z.object({ id: z.string().min(1).max(200) }), annotations: RO },
    async ({ id }) => { const inst = await env.INGEST.get(id); return out({ id, ...(await inst.status()) }); });

  // Recursos
  server.registerResource("cid10", new ResourceTemplate("lcc://cid10/{codigo}", { list: undefined }), { title: "CID-10", mimeType: "application/json" },
    async (uri, vars) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await callDomain(env, "cid", "verificar", { code: String(vars.codigo) })) }] }));
  server.registerResource("medicamento", new ResourceTemplate("lcc://medicamento/{nome}", { list: undefined }), { title: "Medicamento", mimeType: "application/json" },
    async (uri, vars) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await callDomain(env, "medicamento", "verificar", { nome: decodeURIComponent(String(vars.nome)) })) }] }));
  server.registerResource("principio", new ResourceTemplate("lcc://principio/{nome}", { list: undefined }), { title: "Princípio ativo", mimeType: "application/json" },
    async (uri, vars) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await callDomain(env, "principio_ativo", "verificar", { nome: decodeURIComponent(String(vars.nome)) })) }] }));
  server.registerResource("status", "lcc://status", { title: "Status", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await lccStatus(env)) }] }));
  return server;
}
