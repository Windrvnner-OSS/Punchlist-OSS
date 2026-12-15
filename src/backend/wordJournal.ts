import { z } from 'zod';
import type { IndexLine } from './pageIndex';
import { MAX_DATE_MS } from './journalOrder';
import { dealFileScope, dealFiles } from './ownFile';

const id = z.string().min(1);
const pageCount = z.number().int().safe().nonnegative();
const terms = /^(?:[^\s:]+:[1-9][0-9]*(?: [^\s:]+:[1-9][0-9]*)*)?$/;

function validTally(text: string, length: number): boolean {
  if (!text) return length === 0;
  const seen = new Set<string>();
  let total = 0;
  const terms = text.split(' ');
  for (const term of terms) {
    const split = term.lastIndexOf(':');
    seen.add(term.slice(0, split));
    total += Number(term.slice(split + 1));
  }
  return total === length && seen.size === terms.length;
}

const indexLine = z.object({
  d: id, t: z.string(), n: z.array(pageCount), p: z.array(z.string().regex(terms)),
}).refine(({ n, p }) => n.length === p.length && p.every((text, index) => validTally(text, n[index])),
  'Invalid word counts');

const wordLine = z.object({
  v: z.literal(1), pc: id, at: id.refine((at) => Number.isFinite(Date.parse(at))),
  order: z.number().int().safe().max(MAX_DATE_MS).optional(),
  kind: z.literal('words'), docId: id, pages: z.array(indexLine).length(1),
}).refine(({ docId, pages }) => pages.every((page) => page.d === docId), 'Invalid word document id');

export type WordLine = z.infer<typeof wordLine>;
export type WordObservation = { kind: 'words'; docId: string; pages: IndexLine[] };

export function parseWordLine(value: unknown): WordLine {
  return wordLine.parse(value);
}

// Install IDs are single tokens or UUIDs. Read the scope before the segment and any conflict-copy suffix.
const wordFile = /^words-(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[^-]+)-([A-Za-z0-9_]+)-/;

export function wordFileScope(name: string): string | undefined {
  return wordFile.exec(name)?.[1];
}

/** This deal's word journals only: a conflict copy named for two deals belongs to the first (#2466). */
export function wordFilesOf(names: string[], dealId: string): string[] {
  const scope = dealFileScope(dealId);
  return dealFiles(names, 'words', dealId).filter((name) => wordFileScope(name) === scope);
}
