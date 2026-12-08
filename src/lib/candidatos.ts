type Row = Record<string, any>;
export const semAcento = (t: string) => t.normalize("NFKD").replace(/\p{Mark}+/gu, "").toLowerCase().trim();

function distancia(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}

/** Semelhança 0–1 entre o nome escrito e o nome do produto (primeira palavra do produto). */
export function semelhanca(escrito: string, produto: string): number {
  const a = semAcento(escrito), b = semAcento(produto).split(/\s+/)[0] ?? "";
  if (!a || !b) return 0;
  return 1 - distancia(a, b) / Math.max(a.length, b.length);
}

/** Candidatos únicos, ordenados por semelhança; só os que parecem com o nome escrito. */
export function rankCandidatos(escrito: string, lista: Row[], minimo = 0.7, max = 5): Row[] {
  const vistos = new Set<string>();
  return lista
    .filter((c) => { const k = semAcento(String(c.nome ?? "")); if (!k || vistos.has(k)) return false; vistos.add(k); return true; })
    .map((c): Row => ({ ...c, semelhanca: Math.round(semelhanca(escrito, String(c.nome)) * 100) / 100 }))
    .filter((c) => c.semelhanca >= (typeof c.minimo === "number" ? c.minimo : minimo))
    .map(({ minimo: _m, ...c }) => c)
    .sort((x, y) => y.semelhanca - x.semelhanca)
    .slice(0, max);
}
