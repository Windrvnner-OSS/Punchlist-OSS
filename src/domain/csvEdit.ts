/**
 * Writing into a CSV log in place of LibreOffice: only the lines given values are written anew, in the file's own
 * quoting; every other line, the line endings and the byte-order mark stay as they were. The text encoding is kept by
 * the caller. Commas only, as the reader (parseCsv) reads them.
 */
import { maxOf } from './extrema';
import { parseCsv, type SheetEdit } from './sheets';

/** each record's text as it is in the file, and the line ending after it ('' for a last line with none) */
function records(text: string): { raw: string; end: string }[] {
  const out: { raw: string; end: string }[] = []; let start = 0; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;                                                  // "" inside quotes flips twice, so it changes nothing
    else if (!quoted && (c === '\n' || c === '\r')) { const end = c === '\r' && text[i + 1] === '\n' ? '\r\n' : c; out.push({ raw: text.slice(start, i), end }); i += end.length - 1; start = i + 1; }
  }
  if (start < text.length) out.push({ raw: text.slice(start), end: '' });
  return out;
}

/** a record's fields as they are written in the file, quotes and all */
function rawFields(raw: string): string[] {
  const out: string[] = []; let start = 0; let quoted = false;
  for (let i = 0; i < raw.length; i++) { if (raw[i] === '"') quoted = !quoted; else if (raw[i] === ',' && !quoted) { out.push(raw.slice(start, i)); start = i + 1; } }
  out.push(raw.slice(start)); return raw ? out : [];
}

/** `text` with the steps made; `text` is the file decoded, without its byte-order mark */
export function editCsv(text: string, steps: SheetEdit[]): string {
  const recs = records(text);
  const eol = recs.find((r) => r.end)?.end ?? '\r\n';
  const all = recs.every(({ raw }) => rawFields(raw).every((field) => field.startsWith('"')));
  const quote = (value: string) => (all || /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const width = maxOf(recs, (record) => parseCsv(record.raw)[0]?.length ?? 0, 1);
  // Null means the original record is left as written.
  const rows: (string[] | null)[] = recs.map(() => null);
  for (const s of steps) {
    if (s.kind === 'rows') {
      const tail = recs.slice(s.after + 1);
      if (tail.some((record) => record.raw.replace(/[",\s]/g, ''))) {
        throw new Error(`row ${s.after + 2} of the file is not empty`);
      }
      // Reuse blank tail records before adding rows, keeping their original fields and endings (#2309).
      const needed = s.count - tail.length;
      if (needed > 0) {
        const last = recs.at(-1);
        if (last && !last.end) last.end = eol;
        for (let index = 0; index < needed; index++) {
          recs.push({ raw: '', end: eol });
          rows.push(Array<string>(width).fill(quote('')));
        }
      }
    } else {
      while (recs.length <= s.row) {
        recs.push({ raw: '', end: eol });
        rows.push(null);
      }
      const original = rawFields(recs[s.row].raw);
      const fields = rows[s.row] ??= original.slice();
      while (fields.length <= s.col) fields.push(quote(''));
      const value = String(s.value);
      const raw = original[s.col];
      // Keep the original spelling when a supplied value agrees with the file (#2309).
      const unchanged = raw !== undefined && (parseCsv(raw, undefined, { preserveLineBreaks: true })[0]?.[0] ?? '')
        === value;
      fields[s.col] = unchanged ? raw : quote(value);
    }
  }
  return recs.map((record, index) => (rows[index]?.join(',') ?? record.raw) + record.end).join('');
}
