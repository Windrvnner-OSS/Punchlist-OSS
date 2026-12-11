import { z } from 'zod';

const before = z.string().regex(/^\s*$/).optional().describe('Whitespace owned by this citation');
const numericAtom = z.strictObject({
  cite: z.int().positive().describe('The one-based position of the cited source'),
  spelling: z.string().regex(/^\d+$/).optional().describe('The original digits if they contain leading zeros'),
  before,
}).refine(({ cite, spelling }) => spelling === undefined || Number(spelling) === cite)
  .describe('A citation to a source in the record');

const absenceAtom = z.strictObject({
  absent: z.literal(true).describe('Marks a statement that no evidence was found'),
  before,
}).describe('A marker of absent evidence');
export const CitationAtom = z.union([numericAtom, absenceAtom]).describe('A citation or absence marker');
const piece = z.union([z.string().describe('Literal text'), CitationAtom]).describe('Text or attached evidence');
export const CitedInput = z.union([
  z.string().describe('Literal text with no attached evidence'),
  z.array(piece).describe('Ordered pieces of text and attached evidence'),
]).describe('A literal paragraph or its annotated pieces');

export type Piece = z.infer<typeof piece>;
export type Cited = z.infer<typeof CitedInput>;

/** An atom in canonical form. Callers validate with `CitedInput` first, so a bad spelling never gets here. */
function canonicalAtom(atom: Exclude<Piece, string>): Exclude<Piece, string> {
  const space = atom.before ? { before: atom.before } : {};
  if ('absent' in atom) return { absent: true, ...space };
  const { cite, spelling } = atom;
  const digits = spelling && /^\d+$/.test(spelling) && Number(spelling) === cite && spelling !== String(cite);
  return { cite, ...(digits ? { spelling } : {}), ...space };
}

export function cited(pieces: readonly Piece[]): Cited {
  const out: Piece[] = [];
  let text = '';
  for (const part of pieces) {
    if (typeof part === 'string') {
      text += part;
      continue;
    }
    // The whitespace run before an atom belongs to the atom (`before`), so one rendering has one form (#2062).
    const gap = text.match(/\s*$/)?.[0] ?? '';
    const body = text.slice(0, text.length - gap.length);
    if (body) out.push(body);
    out.push(canonicalAtom({ ...part, before: gap + (part.before ?? '') }));
    text = '';
  }
  if (!out.length) return text;
  if (text) out.push(text);
  return out;
}

export function canonicalCited(value: Cited): Cited {
  return typeof value === 'string' ? value : cited(value);
}

export const CitedValue = CitedInput.transform(canonicalCited);
export const CitedBody = z.array(CitedValue);

/** Preserve a marker's leading separator if removing it would join adjacent words (#417). */
export function keepsCitationSeparator(following: string | undefined): boolean {
  return !!following && !/^[\s.,;:!?)\]}"'”’]/.test(following);
}

export function plainCited(value: Cited | null | undefined): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return value.map((part, index) => {
    if (typeof part === 'string') return part;
    const following = value[index + 1];
    return typeof following === 'string' && keepsCitationSeparator(following) ? part.before ?? '' : '';
  }).join('');
}

export function sameCited(left: Cited, right: Cited): boolean {
  return JSON.stringify(canonicalCited(left)) === JSON.stringify(canonicalCited(right));
}

export function piecesFitSources(value: Cited, sourceCount: number): boolean {
  return typeof value === 'string' || value.every((part) =>
    typeof part === 'string' || 'absent' in part || part.cite <= sourceCount);
}

/** Every numeric atom in a finding must name a source in that same record (#2062). */
export function findingPiecesFitSources(body: readonly Cited[], sourceCount: number): boolean {
  return body.every((paragraph) => piecesFitSources(paragraph, sourceCount));
}

/** Literal text and absence atoms do not bind the detail to a source list. */
export function hasNumericFindingCitations(body: readonly Cited[]): boolean {
  return body.some((paragraph) => typeof paragraph !== 'string'
    && paragraph.some((part) => typeof part !== 'string' && 'cite' in part));
}

/** A recognized paragraph needs at least one atom, not just literal strings. */
function isCitationParagraph(data: unknown[]): boolean {
  return data.some((part) => part !== null && typeof part === 'object')
    && data.every((part) => typeof part === 'string' || CitationAtom.safeParse(part).success);
}

export function containsCitationPieces(data: unknown): boolean {
  if (data === null) return false;
  if (typeof data !== 'object') return false;
  const pieces = Array.isArray(data) && isCitationParagraph(data);
  return pieces || Object.values(data).some(containsCitationPieces);
}
