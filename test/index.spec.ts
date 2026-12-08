import { describe, expect, it } from "vitest";
import { normalizeCid, normalizeTerm } from "../src/lib/core";
import { parseDailyMg } from "../src/domains/clinical";
import { baseMoiety } from "../src/ingest/medicamentos";
import { parseAnexoI, parseActHeader, typeFromHint } from "../src/ingest/controlados";
import { parseApresentacao } from "../src/ingest/cmed";
import { readCsvSlice } from "../src/ingest/readers";

describe("normalização", () => {
  it("CID-10 no formato da tabela", () => {
    expect(normalizeCid("f321")).toBe("F32.1");
    expect(normalizeCid(" F32 ")).toBe("F32");
    expect(normalizeCid("F20.0")).toBe("F20.0");
  });
  it("termo como o clinical-terminology-sync", () => {
    expect(normalizeTerm("Cloridrato de Sertralina")).toBe("cloridrato de sertralina");
    expect(normalizeTerm("Ácido Valpróico")).toBe("acido valproico");
  });
  it("sal → base", () => {
    expect(baseMoiety("cloridrato de sertralina")).toBe("sertralina");
    expect(baseMoiety("valproato sodico")).toBe("valproato");
    expect(baseMoiety("clonazepam")).toBe("clonazepam");
  });
});

describe("posologia", () => {
  it("extrai mg/dia", () => {
    expect(parseDailyMg("até 200 mg/dia")).toBe(200);
    expect(parseDailyMg("1 g/dia")).toBe(1000);
    expect(parseDailyMg("500 mcg")).toBe(0.5);
    expect(parseDailyMg("sem número")).toBeNull();
  });
});

describe("Anexo I da Portaria 344", () => {
  const text = [
    "RESOLUÇÃO DA DIRETORIA COLEGIADA ANVISA Nº 999, DE 24 DE NOVEMBRO DE 2025",
    "LISTAS DA PORTARIA SVS/MS Nº 344 DE 12 DE MAIO DE 1998 (DOU DE 1/2/99)",
    "LISTA - B1",
    "LISTA DAS SUBSTÂNCIAS PSICOTRÓPICAS",
    '(Sujeitas à Notificação de Receita "B")',
    "1. Alprazolam",
    "2. Clonazepam",
    "ADENDO:",
    "1) ficam também sob controle:",
    "1.1. os sais, éteres, ésteres e isômeros das substâncias enumeradas acima;",
    "LISTA - C1",
    "LISTA DAS OUTRAS SUBSTÂNCIAS SUJEITAS A CONTROLE ESPECIAL",
    "(Sujeitas à Receita de Controle Especial em duas vias)",
    "1. Sertralina",
  ].join("\n");
  it("cabeçalho do ato", () => expect(parseActHeader(text)).toEqual({ number: "999", date: "2025-11-24" }));
  it("listas, itens, adendos e tipo de receita", () => {
    const l = parseAnexoI(text);
    expect(l.map((x) => x.code)).toEqual(["B1", "C1"]);
    expect(l[0].items).toEqual(["Alprazolam", "Clonazepam"]);
    expect(l[0].adendos[0].text).toContain("sais, éteres");
    expect(typeFromHint(l[0].hint)).toBe("NB");
    expect(typeFromHint(l[1].hint)).toBe("RCE");
  });
});

describe("CMED", () => {
  it("apresentação", () => {
    const p = parseApresentacao("50 MG COM REV CT BL AL PLAS PVC TRANS X 30");
    expect(p.strength).toBe("50 MG");
    expect(p.dose_form).toBe("comprimido");
    expect(p.route).toBe("oral");
  });
});

describe("CSV Anvisa", () => {
  it("aspas, ';' e quebra de linha dentro do campo", async () => {
    const csv = 'A;B;C\n"x";"a;b";"linha1\nlinha2"\n"y";"";"z"\n';
    const body = new Blob([new TextEncoder().encode(csv)]).stream();
    const r = await readCsvSlice(body, { start: 0, count: 10, encoding: "utf-8" });
    expect(r.header).toEqual(["A", "B", "C"]);
    expect(r.rows).toEqual([["x", "a;b", "linha1\nlinha2"], ["y", "", "z"]]);
  });
});
