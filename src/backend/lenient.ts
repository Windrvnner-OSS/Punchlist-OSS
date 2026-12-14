/**
 * Reading what a model sends back. Models are asked for one JSON object and often send something near it: a code fence
 * around it, words before or after, trailing commas, single or curly quotes, bare keys, a line break inside a string,
 * True and None, a reply cut off before its closing brackets, a bare list where an object was asked for. All of that is
 * read here, so that only a reply with nothing usable in it counts as a failed call.
 *
 * This is about form only. What a reply says is still checked by the caller: a citation must name a document that was
 * sent and a page it has, whatever shape it arrived in.
 */
import { jsonrepair } from 'jsonrepair';
import { noted } from '../ports/errorNotes';
import { expected } from '../domain/errors';

export const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** JSON as written, or as repaired; undefined when neither can be read */
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch (error) { expected(error, SyntaxError); /* try it repaired */ }
  try { return JSON.parse(jsonrepair(text)); }
  catch (error) { noted(error, 'reading the repaired text'); return undefined; }
}

/** Find the end of a balanced object or list, ignoring brackets inside strings. */
function blockEnd(reply: string, start: number, open: string, close: string): number {
  let depth = 1;
  let inString = false;
  for (let index = start + 1; index < reply.length; index++) {
    const char = reply[index];
    if (inString) {
      index += Number(char === '\\');
      inString = char !== '"';
      continue;
    }
    if (char === '"') inString = true;
    else if (char === open) depth++;
    else if (char === close && !--depth) return index;
  }
  return -1;
}

/** Complete object blocks in reply order, respecting quoted braces. */
function* blocks(reply: string) {
  for (let start = 0; start < reply.length; start++) {
    if (reply[start] !== '{') continue;
    const end = blockEnd(reply, start, '{', '}');
    if (end < 0) break;
    yield { start, end: end + 1 };
    start = end;
  }
}

type JsonReadOptions = { tailFirst?: boolean; fencesFirst?: boolean };

export function bareListIn(text: string): unknown[] | undefined {
  for (const whole of [text.trim(), ...fencedIn(text)]) {
    if (!whole.startsWith('[')) continue;
    const value = parse(whole);
    if (Array.isArray(value)) return value;
  }
}

/** Recognize lists around complete object blocks without treating brackets in prose as block openers. */
export function objectListsIn(text: string): unknown[][] {
  const lists: unknown[][] = [];
  let listStart = -1;
  let previousEnd = 0;
  for (const { start, end } of blocks(text)) {
    const gap = text.slice(previousEnd, start);
    if (/\[\s*$/.test(gap)) listStart = previousEnd + gap.lastIndexOf('[');
    else if (!/^\s*,\s*$/.test(gap)) listStart = -1;
    previousEnd = end;
    if (listStart < 0) continue;
    const close = /^\s*,?\s*\]/.exec(text.slice(end));
    if (!close) continue;
    const value = parse(text.slice(listStart, end + close[0].length));
    if (Array.isArray(value)) lists.push(value);
    listStart = -1;
  }
  return lists;
}

/**
 * The object in a reply. `keys` are the fields that were asked for: of the objects found, the first that has one of them
 * is the answer, so an aside in braces is not mistaken for it. A reply that is nothing but a list is taken as the
 * first key's list. Null when there is nothing to read.
 */
export function readJson(
  reply: string, keys: string[], options: JsonReadOptions = {},
): Record<string, unknown> | null {
  const text = String(reply ?? '').replace(/^﻿/, '').trim();
  if (!text) return null;
  const bare = bareListIn(text);
  if (bare) return { [keys[0]]: bare };
  let fallback: Record<string, unknown> | null = null;
  for (const v of objectsIn(text, { ...options, fencesFirst: true })) {
    if (keys.some((k) => k in v)) return v;
    fallback ??= v;
  }
  return keys.length ? null : fallback;
}

export function json<Reply = Record<string, unknown>>(text: string, ...keys: string[]): Reply | null {
  return readJson(text, keys) as Reply | null;
}

/** the contents of the fenced blocks of a reply */
const fencedIn = (text: string) => {
  const fences = text.matchAll(/```[a-zA-Z0-9]*\s*([\s\S]*?)(?:```|$)/g);
  return [...fences].map((m) => m[1].trim()).filter(Boolean);
};

/** Every object a reply holds. Complete objects come in reply order unless the caller prioritizes fences. */
export function objectsIn(
  text: string, { tailFirst = false, fencesFirst = false }: JsonReadOptions = {},
): Record<string, unknown>[] {
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  const throughLastBrace = open >= 0 && close > open ? [text.slice(open, close + 1)] : [];
  const throughEnd = open >= 0 ? [text.slice(open)] : [];
  const fenced = fencedIn(text).filter((f) => f.startsWith('{'));
  const complete = Array.from(blocks(text), ({ start, end }) => text.slice(start, end));
  const candidates = [
    ...(fencesFirst ? [...fenced, ...complete] : [...complete, ...fenced]),
    // A cutoff reader that drops the last row needs the incomplete tail, when there is one (#1162).
    ...(tailFirst ? [...throughEnd, ...throughLastBrace] : [...throughLastBrace, ...throughEnd]),
  ];
  return candidates.filter((x, i, all) => all.indexOf(x) === i).map(parse).filter(isObject);
}

/**
 * Whether a reply stops inside its JSON: some bracket of its last block is still open at the end (quotes inside strings
 * respected). A block is the first `{"` (or else the first `{`, or a `[` that leads the reply) and, once one has closed, any later `{"` or `[{`,
 * so that bracketed words or an aside before the answer do not hide a cut in the answer itself. A reply cut short by a
 * service that does not say so looks like this; `readJson` would still read what came before the cut, so the caller has
 * to ask about the rest (limits.ts).
 */
export function unfinished(reply: string): boolean {
  // words before the first block, between blocks and after the last one has closed are not looked at
  const text = String(reply ?? ''); const lead = /^\s*(```[a-zA-Z0-9]*\s*)?\[/.test(text); const keyed = text.search(/\{\s*"/); const start = lead ? text.indexOf('[') : keyed >= 0 ? keyed : text.indexOf('{'); if (start < 0) return false;   // an object with a key, so a stray { in words before it is passed over
  // counted twice, minding quotes and not: a stray quote in a whole reply (36" for inches) throws the first count off but
  // not the second, while a reply cut off leaves a bracket open in both
  let depth = 0, inString = false, bare = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (!depth) { if (i === start || /^(\{\s*"|\[\s*\{)/.test(text.slice(i, i + 40))) { depth = 1; bare = 1; } continue; }   // between blocks: only an object with a key, or a list of objects, opens another
    if (ch === '{' || ch === '[') bare++; else if ((ch === '}' || ch === ']') && bare) bare--;
    if (inString) { if (ch === '\\') i++; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true; else if (ch === '{' || ch === '[') depth++; else if ((ch === '}' || ch === ']') && !--depth) bare = 0;   // it closed: this block is whole
  }
  // a closing bracket inside a string can balance the second count by chance: then a reply that does not end on one is cut off all the same
  return depth > 0 && (bare > 0 || !/[}\]]\s*(```)?\s*$/.test(text));
}

/** a list, whatever was sent: a list as it is, one thing as a list of one, nothing as an empty list */
export const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
/** The first non-string position, or zero when the text list can be read in full. */
export function invalidTextMember(value: unknown): number {
  return list(value).findIndex((member) => typeof member !== 'string') + 1;
}

/**
 * The nonblank strings as written, including edge spaces and tabs, for text stored or shown.
 * Callers with untrusted replies use modelProse or a schema.
 */
export function prose(value: string | readonly string[] | null | undefined): string[] {
  const texts = typeof value === 'string' ? [value] : value ?? [];
  return texts.filter((text) => !!text.trim());
}

export const textMemberProblem = (position: number) => `Text list member ${position} is not a string`;

export class InvalidTextList extends Error {}

// Model text readers and the retry check share these field names.
export const MODEL_TEXT_FIELDS = [
  'affected', 'body', 'dropped', 'keywords', 'need', 'notes', 'paragraphs', 'query', 'text', 'why',
] as const;
export const FOLDER_TEXT_FIELDS = ['folder', 'path', 'name', 'lookFor', 'lookfor', 'query', 'focus'] as const;
export const RISK_TITLE_FIELD = 'title';

type TextField = typeof MODEL_TEXT_FIELDS[number] | typeof FOLDER_TEXT_FIELDS[number];

export function modelProse(reply: object | null | undefined, ...fields: TextField[]): string[] {
  const record = reply as Record<string, unknown> | null | undefined;
  let value: unknown;
  for (const field of fields) {
    value = record?.[field];
    if (value !== null && value !== undefined) break;
  }
  const invalid = invalidTextMember(value);
  if (invalid) throw new InvalidTextList(textMemberProblem(invalid));
  return prose(list(value) as string[]);
}

export const modelStrings = (...args: Parameters<typeof modelProse>): string[] =>
  modelProse(...args).map((text) => text.trim());

/** a whole number given as a number or as its digits ("3", " 12 ", "3*"); null for anything else */
export function int(x: unknown): number | null {
  if (typeof x === 'number') return Number.isInteger(x) ? x : null;
  const m = typeof x === 'string' ? /^\s*(\d{1,9})\s*\*?\s*$/.exec(x) : null; return m ? +m[1] : null;
}
/** The pages a reply names: 12, "12", "p. 12", "page 12" or a range "12-14". A clause number is not a page. */
export function pageSpanOf(x: unknown): { from: number; to: number } | null {
  if (typeof x === 'number') return Number.isInteger(x) ? { from: x, to: x } : null;
  const m = typeof x === 'string'
    ? /^\s*(?:pp?\.?|pages?)?\s*(\d{1,6})(?:\s*[-–—]\s*(\d{1,6}))?\s*$/i.exec(x) : null;
  return m ? { from: +m[1], to: +(m[2] ?? m[1]) } : null;
}
/** a word chosen from a few, however it was capitalized or spaced */
export const word = (x: unknown): string => (typeof x === 'string' ? x.trim().toLowerCase() : '');
/** Decimal digits in a tag like "E7", "[E7]", "E7: text" or plain 7 (#1162, P5-23). */
export function tagDigits(input: unknown, letter: string): string | null {
  if (typeof input === 'number') return Number.isInteger(input) && input > 0 ? BigInt(input).toString() : null;
  if (typeof input !== 'string') return null;
  const text = input.trim();
  const prefix = `(?:${letter}|doc(?:ument)?|item)`;
  const explicit = new RegExp(`^\\W*${prefix}\\s*#?\\s*(\\d+)`, 'i').exec(text);
  const match = explicit ?? /^\W*#?(\d+)\W*$/.exec(text);
  return match ? match[1].replace(/^0+(?=\d)/, '') : null;
}
/** what joins a reply's paragraphs for `fit` and splits them again afterwards: no white space of the model's is lost */
export const PARAGRAPH_SEAM = '\n\u0000\n';
