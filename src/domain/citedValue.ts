import { z } from 'zod';

const before = z.string().regex(/^\s*$/).optional();
const numericAtom = z.strictObject({
  cite: z.int().positive(),
  spelling: z.string().regex(/^\d+$/).optional(),
  before,
}).refine(({ cite, spelling }) => spelling === undefined || Number(spelling) === cite);

export const CitationAtom = z.union([numericAtom, z.strictObject({ absent: z.literal(true), before })]);
const piece = z.union([z.string(), CitationAtom]);
export const CitedInput = z.union([z.string(), z.array(piece)]);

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

export const CitedValue = CitedInput.transform((value): Cited => typeof value === 'string' ? value : cited(value));

export function plainCited(value: Cited): string {
  return typeof value === 'string' ? value : value.filter((part) => typeof part === 'string').join('');
}

export function sameCited(left: Cited, right: Cited): boolean {
  const canonical = (value: Cited) => typeof value === 'string' ? value : cited(value);
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export function piecesFitSources(value: Cited, sourceCount: number): boolean {
  return typeof value === 'string' || value.every((part) =>
    typeof part === 'string' || 'absent' in part || part.cite <= sourceCount);
}
