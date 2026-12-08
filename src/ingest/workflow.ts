/**
 * LccIngestWorkflow (`lcc-ingest`): ingestão real das fontes oficiais para o modelo expandido
 * da D1 clinical-terminology. Cada família: captura (R2 + source_versions) → carga em fatias → relatório.
 * Falha de uma família não interrompe as outras; tudo fica em ingestion_runs.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { hasTable } from "../lib/core";
import { capture, finishRun, startRun } from "./store";
import { loadMedicamentosSlice, MEDICAMENTOS_URL } from "./medicamentos";
import { buildLexicon, loadDcbPage } from "./identity";
import { discoverLatestRdc, loadControlados } from "./controlados";
import { discoverCmedPmc, loadCmedSlice } from "./cmed";
import { discoverPcdts, loadPcdt, loadRename, RENAME_URL } from "./pcdt";

export type Familia = "identidade" | "medicamentos" | "cmed" | "controlados" | "lexico" | "pcdt" | "rename";
export const TODAS: Familia[] = ["identidade", "medicamentos", "cmed", "controlados", "lexico", "pcdt", "rename"];

export interface IngestParams {
  fontes?: Familia[];
  pcdt?: { letras?: string[]; slugs?: string[]; limite?: number };
}

const RETRY = { retries: { limit: 3, delay: "20 seconds" as const, backoff: "exponential" as const }, timeout: "15 minutes" as const };

export class LccIngestWorkflow extends WorkflowEntrypoint<Env, IngestParams> {
  async run(event: WorkflowEvent<IngestParams>, step: WorkflowStep) {
    const fontes = event.payload?.fontes?.length ? event.payload.fontes : TODAS;
    const ready = await step.do("verificar-schema", async () => (await hasTable(this.env.TERMINOLOGY, "assertions")) && (await hasTable(this.env.TERMINOLOGY, "drug_ingredients")));
    if (!ready) throw new Error("Modelo expandido (migrations 0001–0007) não aplicado na D1 clinical-terminology.");
    const report: Record<string, unknown> = {};
    const tag = event.instanceId;

    for (const f of fontes) {
      try {
        switch (f) {
          case "identidade": report[f] = await this.identidade(step, tag); break;
          case "medicamentos": report[f] = await this.medicamentos(step, tag); break;
          case "cmed": report[f] = await this.cmed(step, tag); break;
          case "controlados": report[f] = await this.controlados(step, tag); break;
          case "lexico": report[f] = await step.do("lexico", RETRY, async () => buildLexicon(this.env)); break;
          case "pcdt": report[f] = await this.pcdt(step, tag, event.payload?.pcdt ?? {}); break;
          case "rename": report[f] = await this.rename(step, tag); break;
        }
      } catch (e) {
        report[f] = { erro: e instanceof Error ? e.message : String(e) };
      }
    }
    return report;
  }

  private async identidade(step: WorkflowStep, tag: string) {
    const runId = await step.do("identidade:inicio", async () => startRun(this.env, null, `identidade|${tag}`, "DCB legada → drug_ingredients"));
    let read = 0, written = 0;
    for (let page = 0; page < 20; page++) {
      const r = await step.do(`identidade:dcb:${page}`, RETRY, async () => loadDcbPage(this.env, page));
      read += r.read; written += r.written;
      if (r.done) break;
    }
    await step.do("identidade:fim", async () => finishRun(this.env, runId, "ok", read, written));
    return { read, written };
  }

  private async medicamentos(step: WorkflowStep, tag: string) {
    const cap = await step.do("medicamentos:captura", RETRY, async () =>
      capture(this.env, { id: "anvisa-dados-abertos-medicamentos", org: "Anvisa", kind: "consolidacao", url: MEDICAMENTOS_URL, title: "Dados Abertos — Medicamentos registrados (Anvisa)" }));
    const runId = await step.do("medicamentos:inicio", async () => startRun(this.env, cap.sourceVersionId, `medicamentos|${cap.sha256}|${tag}`, `CSV ${cap.bytes} bytes`));
    let read = 0, written = 0;
    for (let slice = 0; slice < 60; slice++) {
      const r = await step.do(`medicamentos:fatia:${slice}`, RETRY, async () => loadMedicamentosSlice(this.env, cap.key, cap.sourceVersionId, slice));
      read += r.read; written += r.written;
      if (r.done) break;
    }
    await step.do("medicamentos:fim", async () => finishRun(this.env, runId, "ok", read, written));
    return { source_version: cap.sourceVersionId, sha256: cap.sha256, read, written };
  }

  private async cmed(step: WorkflowStep, tag: string) {
    const url = await step.do("cmed:descoberta", RETRY, async () => discoverCmedPmc());
    const cap = await step.do("cmed:captura", RETRY, async () =>
      capture(this.env, { id: "anvisa-cmed-pmc", org: "Anvisa/CMED", kind: "consolidacao", url, title: "CMED — Lista de preços máximos ao consumidor (PMC)" }));
    const runId = await step.do("cmed:inicio", async () => startRun(this.env, cap.sourceVersionId, `cmed|${cap.sha256}|${tag}`, url));
    let read = 0, written = 0;
    for (let slice = 0; slice < 10; slice++) {
      const r = await step.do(`cmed:fatia:${slice}`, RETRY, async () => loadCmedSlice(this.env, cap.key, cap.sourceVersionId, slice));
      read += r.read; written += r.written;
      if (r.done) break;
    }
    await step.do("cmed:fim", async () => finishRun(this.env, runId, "ok", read, written));
    return { url, read, written };
  }

  private async controlados(step: WorkflowStep, tag: string) {
    const url = await step.do("controlados:descoberta", RETRY, async () => discoverLatestRdc());
    const cap = await step.do("controlados:captura", RETRY, async () =>
      capture(this.env, { id: "anvisa-portaria344-anexo1", org: "Anvisa", kind: "RDC", url, title: "Portaria SVS/MS nº 344/1998 — Anexo I (listas), versão consolidada por RDC" }));
    const runId = await step.do("controlados:inicio", async () => startRun(this.env, cap.sourceVersionId, `controlados|${cap.sha256}|${tag}`, url));
    const r = await step.do("controlados:carga", RETRY, async () => loadControlados(this.env, cap.key, cap.sourceVersionId));
    await step.do("controlados:fim", async () => finishRun(this.env, runId, "ok", r.read, r.written, `RDC ${r.act}`));
    return { url, ...r };
  }

  private async pcdt(step: WorkflowStep, tag: string, opts: { letras?: string[]; slugs?: string[]; limite?: number }) {
    const list = await step.do("pcdt:descoberta", RETRY, async () => discoverPcdts(opts));
    const items = opts.limite ? list.slice(0, opts.limite) : list;
    const out: Record<string, unknown>[] = [];
    for (const p of items) {
      try {
        const cap = await step.do(`pcdt:captura:${p.slug}`, RETRY, async () =>
          capture(this.env, { id: `ms-pcdt-${p.slug}`, org: "Ministério da Saúde", kind: "PCDT", url: p.url, title: `PCDT — ${p.title}` }));
        const runId = await step.do(`pcdt:inicio:${p.slug}`, async () => startRun(this.env, cap.sourceVersionId, `pcdt|${p.slug}|${cap.sha256}|${tag}`, p.url));
        const r = await step.do(`pcdt:extracao:${p.slug}`, { ...RETRY, timeout: "30 minutes" }, async () => loadPcdt(this.env, cap.key, cap.sourceVersionId, p.title));
        await step.do(`pcdt:fim:${p.slug}`, async () => finishRun(this.env, runId, "ok", r.regimes_aceitos + r.regimes_rejeitados, r.written, JSON.stringify(r).slice(0, 900)));
        out.push({ slug: p.slug, ...r });
      } catch (e) {
        out.push({ slug: p.slug, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return { total: items.length, protocolos: out };
  }

  private async rename(step: WorkflowStep, tag: string) {
    const cap = await step.do("rename:captura", RETRY, async () =>
      capture(this.env, { id: "ms-rename-2024", org: "Ministério da Saúde", kind: "Rename", url: RENAME_URL, title: "RENAME 2024 — Relação Nacional de Medicamentos Essenciais" }));
    const runId = await step.do("rename:inicio", async () => startRun(this.env, cap.sourceVersionId, `rename|${cap.sha256}|${tag}`, RENAME_URL));
    const r = await step.do("rename:carga", RETRY, async () => loadRename(this.env, cap.key, cap.sourceVersionId));
    await step.do("rename:fim", async () => finishRun(this.env, runId, "ok", r.ingredientes_verificados, r.written));
    return r;
  }
}
