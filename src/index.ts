/**
 * LCC — LinguisticClinicalCorpus. Worker de consulta terminológica oficial.
 * Superfícies: RPC (LccRPC), actor-actor (Agents SDK), MCP (/mcp), HTTP (/health, /status).
 * A autenticação de borda (Cloudflare Access) fica fora do código.
 */
import { createMcpHandler } from "agents/mcp/server";
import { routeAgentRequest } from "agents";
import { buildMcpServer } from "./mcp";
import { lccStatus } from "./rpc";

export { LccRPC } from "./rpc";
export { LccAgent } from "./agents/coordinator";
export { CidAgent, MedicamentoAgent, PrincipioAtivoAgent, PosologiaAgent, InteracaoAgent, NormaAgent, ProtocoloAgent, LinguisticAgent } from "./agents/domain";
export { LccIngestWorkflow } from "./ingest/workflow";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        if (env.MCP_ENABLED !== "true") return new Response(JSON.stringify({ error: "mcp_disabled" }), { status: 404, headers: JSON_HEADERS });
        const handler = createMcpHandler(() => buildMcpServer(env), { route: "/mcp" });
        return handler(request, env, ctx);
      }
      if (url.pathname === "/health" || url.pathname === "/status") {
        return new Response(JSON.stringify(await lccStatus(env), null, 2), { headers: JSON_HEADERS });
      }
      if (url.pathname === "/") {
        return new Response(JSON.stringify({ service: "lcc", mcp: "/mcp", health: "/health", rpc: "LccRPC" }), { headers: JSON_HEADERS });
      }
      const agentResponse = await routeAgentRequest(request, env);
      if (agentResponse) return agentResponse;
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: JSON_HEADERS });
    } catch (e) {
      console.error(JSON.stringify({ msg: "lcc_fetch_failed", path: url.pathname, error: String(e).slice(0, 500) }));
      return new Response(JSON.stringify({ error: "internal_error" }), { status: 500, headers: JSON_HEADERS });
    }
  },
} satisfies ExportedHandler<Env>;
