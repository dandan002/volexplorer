/**
 * Minimal RFC 4180 CSV reader for DTCC files: every field quoted in 2026 files, unquoted header in
 * 2024–2025 files, LF (or CRLF) line endings, "" escapes. Yields rows as string arrays.
 */
export function* csvRows(text: string): Generator<string[]> {
  const n = text.length;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1; // BOM
  while (i < n) {
    const row: string[] = [];
    for (;;) {
      let field = '';
      if (text[i] === '"') {
        i++;
        for (;;) {
          const q = text.indexOf('"', i);
          if (q === -1) {
            field += text.slice(i);
            i = n;
            break;
          }
          field += text.slice(i, q);
          i = q + 1;
          if (text[i] === '"') {
            field += '"';
            i++;
          } else break;
        }
      } else {
        let j = i;
        while (j < n) {
          const c = text.charCodeAt(j);
          if (c === 44 /* , */ || c === 10 /* \n */ || c === 13 /* \r */) break;
          j++;
        }
        field = text.slice(i, j);
        i = j;
      }
      row.push(field);
      const c = text.charCodeAt(i);
      if (c === 44) {
        i++;
        continue;
      }
      if (c === 13) i++;
      if (text.charCodeAt(i) === 10) i++;
      break;
    }
    if (row.length === 1 && row[0] === '') continue; // blank line
    yield row;
  }
}

/** Parse a CSV into header-keyed records. */
export function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const it = csvRows(text);
  const first = it.next();
  if (first.done) return { header: [], rows: [] };
  const header = first.value.map((h) => h.trim());
  const rows: string[][] = [];
  for (const r of it) rows.push(r);
  return { header, rows };
}
