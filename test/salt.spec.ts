import { describe, expect, it } from "vitest";
import { saltBase } from "../src/domains/clinical";

describe("saltBase", () => {
  it("tira o sal e a hidratação", () => {
    expect(saltBase("dimesilato de lisdexanfetamina")).toBe("lisdexanfetamina");
    expect(saltBase("Cloridrato de Sertralina")).toBe("sertralina");
    expect(saltBase("succinato de desvenlafaxina monoidratado")).toBe("desvenlafaxina");
  });
  it("sem sal não muda", () => {
    expect(saltBase("clonazepam")).toBeNull();
  });
});


import { rankCandidatos } from "../src/lib/candidatos";
describe("rankCandidatos", () => {
  it("Atenta fica com Atentah e descarta atenolol", () => {
    const r = rankCandidatos("Atenta", [{ nome: "ATENOLOL" }, { nome: "ATENTAH", principio: "cloridrato de atomoxetina" }, { nome: "ATEROMA" }, { nome: "ATENTAH" }]);
    expect(r.map((x) => x.nome)).toEqual(["ATENTAH"]);
  });
  it("Ymee fica com AYMEE (produto da vilazodona citada no documento)", () => {
    const r = rankCandidatos("Ymee", [{ nome: "VIIBRYD" }, { nome: "AYMEE" }]);
    expect(r.map((x) => x.nome)).toEqual(["AYMEE"]);
  });
  it("Hymez: AYMEE entra quando vem do princípio citado no documento, não pela busca geral", () => {
    expect(rankCandidatos("Hymez", [{ nome: "AYMEE" }])).toEqual([]);
    const r = rankCandidatos("Hymez", [{ nome: "AYMEE", origem: "principio_no_documento", minimo: 0.5 }, { nome: "VIIBRYD", minimo: 0.5 }]);
    expect(r.map((x) => x.nome)).toEqual(["AYMEE"]);
    expect(r[0]).not.toHaveProperty("minimo");
  });
});
