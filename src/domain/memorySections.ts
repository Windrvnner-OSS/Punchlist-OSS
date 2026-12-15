import MarkdownIt from 'markdown-it';
import { memoryLines } from './dealMemory';

/**
 * A topic's text as sections that start at a `## ` line. The model names, adds, replaces, renames and removes them
 * through operations that code applies, so a lookup updates what is there instead of appending to it. Each
 * operation names its target by heading plus the text the model was shown and is refused when either no longer
 * matches, as Claude's memory tool refuses a missing or non-unique `str_replace` (#1739).
 */
export type MemorySection = { heading: string; text: string; eol: string; mark: string };
type Sections = { preamble: string; sections: MemorySection[] };
/** `shown` is the text the model read; it is left out for a section the batch itself has already changed. */
export type Target = { heading: string; shown?: string };
export type SectionResult = { ok: true; text: string } | { ok: false; reason: string };

// The hashes and the space or tab after them stay as written; CommonMark allows either (#1739).
const HEADING = /^(##[ \t]+)(.+)$/;

// `html` is on so an HTML block is recognised as one, as CommonMark reads it; only block structure is used.
const markdown = new MarkdownIt({ html: true });

/**
 * The line numbers where a `## ` heading starts. A CommonMark parser decides, as every Markdown reader does, so a
 * `## ` line inside a code fence is text and not a heading (#1739).
 */
function headingLines(text: string): Set<number> {
  const starts = new Set<number>();
  for (const token of markdown.parse(text, {})) {
    if (token.type === 'heading_open' && token.markup === '##' && token.map) starts.add(token.map[0]);
  }
  return starts;
}

export function splitSections(text: string): Sections {
  const result: Sections = { preamble: '', sections: [] };
  const parts = memoryLines(text);
  const starts = headingLines(text);
  for (let at = 0; at < parts.length; at += 2) {
    const line = parts[at];
    const eol = parts[at + 1] ?? '';
    const found = starts.has(at / 2) ? HEADING.exec(line) : null;
    if (found) result.sections.push({ heading: found[2], text: '', eol, mark: found[1] });
    else if (result.sections.length) result.sections[result.sections.length - 1].text += line + eol;
    else result.preamble += line + eol;
  }
  return result;
}

export function joinSections({ preamble, sections }: Sections): string {
  return preamble + sections.map(({ heading, text, eol, mark }) => `${mark}${heading}${eol}${text}`).join('');
}

/** A body ends its last line, so the next heading starts on a line of its own. */
const closed = (body: string, eol = '\n') => (/[\r\n]$/.test(body) ? body : `${body}${eol}`);
/** A repeat is judged by its lines, so a reply in LF matches a topic in CRLF. */
const lineBreaksAlike = (left: string, right: string) => left.replace(/\r\n/g, '\n') === right.replace(/\r\n/g, '\n');
/** The blank lines a section ends with, so a replacement keeps the layout before the next heading. */
function trailingBlankLines(text: string): string {
  const parts = memoryLines(text);
  let from = parts.length;
  while (from >= 2 && parts[from - 2].trim() === '') from -= 2;
  return from < parts.length && from >= 2 ? parts.slice(from).join('') : '';
}
const leavesOpen = (held: MemorySection) => (
  `Section "${held.heading}" leaves a code fence or HTML block open, so the sections after it are hidden; `
  + 'fix it with edit memory'
);
const refuse = (reason: string): SectionResult => ({ ok: false, reason });
const startsSection = (body: string) => splitSections(body).sections.length > 0;

function badHeading(heading: string): string | undefined {
  return HEADING.test(`## ${heading}`) && heading.trim() ? undefined : 'A heading must be one non-empty line';
}

/** A heading placed after the body is lost when the body opens a code fence it never closes. */
const swallowsNextHeading = (body: string) => !startsSection(`${closed(body)}## After\n`);

function badBody(body: string): string | undefined {
  if (startsSection(body)) return 'Section text cannot hold a line that starts with "## "';
  return swallowsNextHeading(body) ? 'Section text cannot hold an unclosed code fence or HTML block' : undefined;
}

/** Find the section a target names, or say why not. */
function find(parts: Sections, { heading, shown }: Target): MemorySection | string {
  const matches = parts.sections.filter((section) => section.heading === heading);
  if (matches.length > 1) return `More than one section is headed "${heading}"`;
  const [held] = matches;
  if (!held) return `No section "${heading}"`;
  if (swallowsNextHeading(held.text)) return leavesOpen(held);
  return shown === undefined || held.text === shown ? held : `Section "${heading}" changed since it was read`;
}

/**
 * The text a change produces, if it still splits into exactly the sections the change meant. An unclosed code fence
 * would otherwise swallow the headings after it and hide those sections from the next lookup (#1739).
 */
function written(parts: Sections): SectionResult {
  const text = joinSections(parts);
  const meant = parts.sections.map((section) => section.heading);
  const read = splitSections(text).sections.map((section) => section.heading);
  const same = meant.length === read.length && meant.every((heading, at) => heading === read[at]);
  if (same) return { ok: true, text };
  const open = parts.sections.find((section) => swallowsNextHeading(section.text));
  return refuse(open ? leavesOpen(open) : 'The text would hide a section');
}

function edit(text: string, target: Target, change: (held: MemorySection, parts: Sections) => string | undefined) {
  const parts = splitSections(text);
  const held = find(parts, target);
  if (typeof held === 'string') return refuse(held);
  const problem = change(held, parts);
  return problem ? refuse(problem) : written(parts);
}

export function replaceSection(text: string, target: Target, body: string): SectionResult {
  const bad = badBody(body);
  if (bad) return refuse(bad);
  return edit(text, target, (held) => {
    // A heading that ended the text has no line break yet; its new body needs one after it.
    held.eol ||= '\n';
    const next = closed(body, held.eol);
    const blanks = trailingBlankLines(held.text);
    const alreadyEnds = blanks !== '' && next.endsWith(blanks) && /[\r\n]$/.test(next.slice(0, -blanks.length));
    held.text = alreadyEnds ? next : next + blanks;
    return undefined;
  });
}

export function renameSection(text: string, target: Target, heading: string): SectionResult {
  const bad = badHeading(heading);
  if (bad) return refuse(bad);
  return edit(text, target, (held, parts) => {
    if (parts.sections.some((one) => one !== held && one.heading === heading)) return `A section "${heading}" exists`;
    held.heading = heading;
    return undefined;
  });
}

export function removeSection(text: string, target: Target): SectionResult {
  return edit(text, target, (held, parts) => {
    parts.sections.splice(parts.sections.indexOf(held), 1);
    return undefined;
  });
}

export function addSection(text: string, heading: string, body: string): SectionResult {
  const bad = badHeading(heading) ?? badBody(body);
  if (bad) return refuse(bad);
  const parts = splitSections(text);
  const matches = parts.sections.filter((one) => one.heading === heading);
  if (matches.length > 1) return refuse(`More than one section is headed "${heading}"`);
  const [held] = matches;
  const repeat = held && lineBreaksAlike(held.text, closed(body, held.eol || '\n'));
  if (held) return repeat ? { ok: true, text } : refuse(`A section "${heading}" exists`);
  const last = parts.sections.at(-1);
  const eol = last?.eol || '\n';
  if (last && !/[\r\n]$/.test(last.text)) last.text += eol;
  if (!last && parts.preamble && !/[\r\n]$/.test(parts.preamble)) parts.preamble += eol;
  parts.sections.push({ heading, text: closed(body, eol), eol, mark: '## ' });
  return written(parts);
}
