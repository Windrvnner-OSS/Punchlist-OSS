import { z } from 'zod';
import {
  canonicalCited, CitedInput, findingPiecesFitSources, hasNumericFindingCitations, type Cited,
} from '../../domain/citedValue';
import type { Finding, Source } from '../../domain/model';
import { fail, invalid, ok } from '../../domain/result';
import { canonical } from '../../domain/versions';

export const FindingBodyInput = z.array(CitedInput);

function takeParagraph(held: Cited[], matches: (paragraph: Cited) => boolean): Cited | undefined {
  const index = held.findIndex(matches);
  return index < 0 ? undefined : held.splice(index, 1)[0];
}

/** Retain exact matches first, then preserve spacing only for plain paragraphs (#1215, #2062). */
export function typedParagraphs(typed: Cited[], held: Cited[]): Cited[] {
  const unused = [...held];
  const values = typed.map(canonicalCited);
  const exact = values.map((value) => takeParagraph(unused, (existing) => sameEditValue(existing, value)));
  return values.flatMap((value, index): Cited[] => {
    const matched = exact[index];
    if (matched !== undefined) return [matched];
    if (typeof value !== 'string') return [value];
    const trimmed = value.trim();
    if (!trimmed) return [];
    const plain = takeParagraph(unused, (existing) => typeof existing === 'string' && existing.trim() === trimmed);
    return [plain ?? trimmed];
  });
}

export const sameEditValue = (left: unknown, right: unknown) =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
type FindingWords = Pick<Finding, 'title' | 'workstream' | 'body'>;
type FindingObservation = FindingWords & { sources?: Source[] };

/** Explicit ordinals in a changed body can only name sources seen with that edit snapshot (#2062). */
export function checkEditSources(body: Cited[], changed: boolean, base: FindingObservation | undefined, held: Finding) {
  if (!findingPiecesFitSources(body, held.sources.length)) {
    const message = 'A citation does not name a source on this finding';
    return fail({ kind: 'rejected', message, recordId: held.id });
  }
  const requiresObservation = changed && hasNumericFindingCitations(body);
  if (!requiresObservation) return ok(undefined);
  if (!base) return ok(undefined);
  if (fitsObservedSources(body, base.sources, held.sources)) return ok(undefined);
  const message = 'The citation sources changed or were not observed. Read the finding before editing again';
  return fail({ kind: 'rejected', message, recordId: held.id });
}

function fitsObservedSources(body: Cited[], observed: Source[] | undefined, current: Source[]): boolean {
  return !!observed && sameEditValue(observed, current.slice(0, observed.length))
    && findingPiecesFitSources(body, observed.length);
}

/** Keep exact snapshot matches before trimming typed words, including blank paragraphs (#1935). */
export function mergeFindingWords(input: FindingWords & { base?: FindingObservation }, held: Finding) {
  const base = input.base && { ...input.base, body: input.base.body.map(canonicalCited) };
  const before = base ?? held;
  const title = input.title === before.title ? before.title : input.title.trim();
  if (!title) return fail(invalid('Give the finding a title', { title: 'Give the finding a title' }));
  const submitted = input.body.map(canonicalCited);
  const body = sameEditValue(submitted, before.body) ? before.body : typedParagraphs(input.body, before.body);
  if (!base) return ok({ title, workstream: input.workstream, body });

  const clashes: string[] = [];
  const merge = <T,>(name: string, mine: T, was: T, now: T): T => {
    if (sameEditValue(mine, was)) return now;
    const clash = !sameEditValue(now, was) && !sameEditValue(now, mine);
    if (clash) clashes.push(name);
    return mine;
  };
  const merged = {
    title: merge('title', title, base.title, held.title),
    workstream: merge('workstream', input.workstream, base.workstream, held.workstream),
    body: merge('detail', body, base.body, held.body),
  };
  if (!clashes.length) return ok(merged);
  const message = `The ${clashes.join(' and ')} changed elsewhere while you were editing. `
    + 'Cancel to see the latest, then make your change again';
  return fail({ kind: 'rejected', message, recordId: held.id });
}

