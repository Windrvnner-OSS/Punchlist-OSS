/** The index after the closing quote, or -1 when the string has not ended. */
export function stringEnd(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
    else if (text[i] === '\n') return -1;
  }
  return -1;
}

/** Find a value's end so callers can parse only text that was actually written. */
export function jsonValueEnd(text: string, at: number): number {
  const first = text[at];
  if (first === '"') return stringEnd(text, at);
  if (first !== '{' && first !== '[') {
    const token = /^[^,\s\]}]+/.exec(text.slice(at));
    return token ? at + token[0].length : -1;
  }
  return structureEnd(text, at);
}

function structureEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      if (end < 0) return -1;
      i = end - 1;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if ((ch === '}' || ch === ']') && --depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

export const objectEnd = (text: string, at: number) => text[at] === '{' ? structureEnd(text, at) : -1;

function afterSpace(text: string, at: number): number {
  while (at < text.length && /\s/.test(text[at])) at++;
  return at;
}

type Rows = { rows: unknown[]; end: number; tail?: string };

/** Keep complete array entries, even when the reply ends inside a later entry. */
function arrayRows(text: string, at: number): Rows {
  const rows: unknown[] = [];
  let start = afterSpace(text, at + 1);
  while (start < text.length && text[start] !== ']') {
    const end = jsonValueEnd(text, start);
    if (end < 0) return { rows, end: text.length, tail: text.slice(start) };
    try { rows.push(JSON.parse(text.slice(start, end))); } catch { /* this entry was invalid */ }
    start = afterSpace(text, end);
    if (text[start] !== ',') break;
    start = afterSpace(text, start + 1);
  }
  return { rows, end: text[start] === ']' ? start + 1 : start };
}

function namedArray(text: string, at: number, key: string): number {
  let name = afterSpace(text, at + 1);
  while (text[name] === '"') {
    const end = stringEnd(text, name);
    if (end < 0) break;
    const colon = afterSpace(text, end);
    if (text[colon] !== ':') break;
    const value = afterSpace(text, colon + 1);
    if (text.slice(name + 1, end - 1) === key && text[value] === '[') return value;
    const next = jsonValueEnd(text, value);
    if (next < 0) break;
    const comma = afterSpace(text, next);
    if (text[comma] !== ',') break;
    name = afterSpace(text, comma + 1);
  }
  return -1;
}

/** Read a named reply array, or the final bare array when the model omits its wrapper. */
export function replyRows(text: string, key: 'results' | 'affected' = 'results'): Rows {
  const opener = /\{\s*(?=")|\[/g;
  let result: Rows = { rows: [], end: 0 };
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    if (match[0] === '[') {
      result = arrayRows(text, match.index);
      opener.lastIndex = result.end;
      continue;
    }
    const named = namedArray(text, match.index, key);
    if (named >= 0) return arrayRows(text, named);
    const end = jsonValueEnd(text, match.index);
    if (end < 0) break;
    opener.lastIndex = end;
  }
  return result;
}
