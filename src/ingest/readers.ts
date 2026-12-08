/**
 * Leitores em streaming para arquivos oficiais grandes, sem carregar tudo na memória:
 * - CSV (Anvisa, latin1, ';', aspas com quebras de linha internas);
 * - XLSX (CMED): leitura do zip pelo diretório central + DecompressionStream, sharedStrings e linhas.
 */

/** Lê registros CSV [start, start+count) — ignora o cabeçalho (registro 0). */
export async function readCsvSlice(
  body: ReadableStream<Uint8Array>,
  opts: { start: number; count: number; encoding?: string; delimiter?: string },
): Promise<{ header: string[]; rows: string[][]; done: boolean }> {
  const delim = opts.delimiter ?? ";";
  const reader = body.pipeThrough(new TextDecoderStream(opts.encoding ?? "latin1") as unknown as TransformStream<Uint8Array, string>).getReader();
  let header: string[] = [];
  const rows: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let pendingQuote = false; // aspas vistas dentro de campo entre aspas (pode ser "" escapado)
  let index = -1; // -1 = cabeçalho
  const end = opts.start + opts.count;
  let finished = false;

  const pushRecord = () => {
    record.push(field);
    field = "";
    if (index === -1) header = record;
    else if (index >= opts.start && index < end && !(record.length === 1 && record[0] === "")) rows.push(record);
    record = [];
    index++;
    if (index >= end) finished = true;
  };

  outer: while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (inQuotes) {
        if (pendingQuote) {
          pendingQuote = false;
          if (ch === '"') { field += '"'; continue; }
          inQuotes = false; // fecha aspas; processa ch como fora de aspas
        } else if (ch === '"') { pendingQuote = true; continue; }
        else { field += ch; continue; }
      }
      if (ch === '"' && field === "") { inQuotes = true; continue; }
      if (ch === delim) { record.push(field); field = ""; continue; }
      if (ch === "\n") { pushRecord(); if (finished) break outer; continue; }
      if (ch === "\r") continue;
      field += ch;
    }
  }
  if (!finished && (field !== "" || record.length)) pushRecord();
  await reader.cancel().catch(() => {});
  return { header, rows, done: !finished };
}

// ------------------------------------------------------------------ ZIP / XLSX
interface ZipEntry { name: string; method: number; compSize: number; size: number; localOffset: number }

export function zipEntries(buf: Uint8Array): ZipEntry[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: EOCD não encontrado");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("zip: diretório central inválido");
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true);
    const clen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    out.push({ name, method, compSize, size, localOffset });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

export function zipEntryStream(buf: Uint8Array, e: ZipEntry): ReadableStream<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(e.localOffset, true) !== 0x04034b50) throw new Error("zip: cabeçalho local inválido");
  const nlen = dv.getUint16(e.localOffset + 26, true);
  const elen = dv.getUint16(e.localOffset + 28, true);
  const start = e.localOffset + 30 + nlen + elen;
  const data = buf.subarray(start, start + e.compSize);
  const raw = new Blob([data]).stream();
  const bytes = e.method === 8 ? raw.pipeThrough(new DecompressionStream("deflate-raw")) : raw;
  return bytes.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>);
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** Itera elementos completos `<tag ...>...</tag>` de um stream XML. */
async function* xmlElements(stream: ReadableStream<string>, tag: string): AsyncGenerator<string> {
  const reader = stream.getReader();
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    let s: number;
    while ((s = buf.indexOf(open)) >= 0) {
      // garante que é a tag (e não prefixo de outra) — próximo char é espaço, '>' ou '/'
      const nc = buf[s + open.length];
      if (nc === undefined) break;
      if (nc !== " " && nc !== ">" && nc !== "/") { buf = buf.slice(s + open.length); continue; }
      const selfClose = buf.indexOf("/>", s);
      const gt = buf.indexOf(">", s);
      if (gt < 0) break;
      if (selfClose >= 0 && selfClose + 1 === gt) { yield buf.slice(s, gt + 1); buf = buf.slice(gt + 1); continue; }
      const e = buf.indexOf(close, s);
      if (e < 0) break;
      yield buf.slice(s, e + close.length);
      buf = buf.slice(e + close.length);
    }
    if (done) break;
    if (buf.length > 4_000_000 && buf.indexOf(open) < 0) buf = buf.slice(-open.length);
  }
}

export async function readSharedStrings(buf: Uint8Array, entries: ZipEntry[]): Promise<string[]> {
  const e = entries.find((x) => x.name === "xl/sharedStrings.xml");
  if (!e) return [];
  const out: string[] = [];
  for await (const si of xmlElements(zipEntryStream(buf, e), "si")) {
    let t = "";
    for (const m of si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) t += m[1];
    out.push(unescapeXml(t));
  }
  return out;
}

function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Linhas da planilha como arrays de células (strings resolvidas), [start, start+count). */
export async function readSheetRows(
  buf: Uint8Array,
  sheetPath: string,
  strings: string[],
  opts: { start: number; count: number },
): Promise<{ rows: string[][]; done: boolean }> {
  const entries = zipEntries(buf);
  const e = entries.find((x) => x.name === sheetPath);
  if (!e) throw new Error(`xlsx: ${sheetPath} não encontrado`);
  const rows: string[][] = [];
  let i = 0;
  const end = opts.start + opts.count;
  for await (const row of xmlElements(zipEntryStream(buf, e), "row")) {
    if (i >= end) return { rows, done: false };
    if (i >= opts.start) {
      const cells: string[] = [];
      for (const m of row.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = m[1];
        const inner = m[2] ?? "";
        const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1];
        if (!ref) continue;
        const t = /t="([^"]+)"/.exec(attrs)?.[1];
        let v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
        if (t === "s" && v) v = strings[Number(v)] ?? "";
        else if (t === "inlineStr") v = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/.exec(inner)?.[1] ?? "";
        cells[colIndex(ref)] = unescapeXml(v).trim();
      }
      rows.push(cells);
    }
    i++;
  }
  return { rows, done: true };
}

/** Sheet de dados: escolhe a maior planilha do arquivo. */
export function largestSheet(buf: Uint8Array): string {
  const sheets = zipEntries(buf).filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/.test(x.name));
  sheets.sort((a, b) => b.size - a.size);
  if (!sheets.length) throw new Error("xlsx: sem planilhas");
  return sheets[0].name;
}
