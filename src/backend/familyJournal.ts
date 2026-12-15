import { z } from 'zod';
import { sha256 } from '../domain/sha256';
import { candidatePairKey } from './meaningSearch';

const id = z.string().min(1);
const ids = z.array(id);
const scope = z.enum(['full', 'partial']);
const score = z.number().finite();
// Float32 cosine scores can round past one.
const pair = z.tuple([id, id]);
const scores = z.array(z.tuple([id, id, score])).refine((rows) => {
  const keys = new Set(rows.map(([left, right]) => candidatePairKey([left, right])));
  return keys.size === rows.length && rows.every(([left, right]) => left < right);
});
const version = z.object({
  id, renditions: ids.min(1), completeness: z.enum(['complete', 'partial']),
  backing: z.object({ scope, original: id.nullable(), originalPages: z.array(z.number().int().positive()).optional() })
    .optional(),
  attachments: ids.optional(),
});
const family = z.object({
  versions: z.array(version).min(1), latestVersionId: id.optional(),
  lastCompleteVersionId: id.optional(), attachments: ids.optional(), order: z.array(pair).optional(),
});
const comparison = z.object({
  candidate: id, scope, original: id.nullable(), clean: id.nullable(),
  renditions: ids.min(2).max(2).optional(), bundle: id.optional(),
});
const outcome = z.object({
  kind: z.literal('family'), input: ids.min(2), fingerprint: id,
  families: z.array(family), comparisons: z.array(comparison), scores,
  checkedPairs: z.array(pair), checkedMeaning: z.array(pair),
  comparisonCandidates: z.array(pair), unresolvedComparisons: ids.optional(), gone: ids,
  departureProof: z.array(z.object({ docId: id, evidence: id, content: id, places: ids })).optional(),
});
const batch = z.object({
  kind: z.literal('familyScores'), model: id, scores: scores.refine((rows) => rows.length > 0),
});
const header = {
  v: z.literal(1), pc: id, at: id.refine((at) => Number.isFinite(Date.parse(at))),
  order: z.number().int().safe().optional(),
};

export type FamilyOutcome = Omit<z.infer<typeof outcome>, 'families'> & {
  families: readonly import('./families').FamilyDecision[];
};
export type StoredComparison = z.infer<typeof comparison>;

export function comparisonEntries(outcomes: readonly FamilyOutcome[] = []) {
  return outcomes.flatMap(({ comparisons }) => comparisons.flatMap((record) =>
    (record.renditions ?? [record.candidate]).map((candidate) => ({ ...record, candidate }))));
}

export type ScoreRows = z.infer<typeof scores>;
export type FamilyObservation = FamilyOutcome | z.infer<typeof batch>;
export type FamilyLine = FamilyObservation & { v: 1; pc: string; at: string; order?: number };
export type SharedFamilyScore = { model: string; score: number };

export const familyKey = (input: readonly string[]) => sha256(JSON.stringify([...input].sort()));

/** #1801: Remove versions with no remaining predecessors. A cycle prevents its versions from being removed. */
function hasOrderCycle(order: readonly (readonly [string, string])[]): boolean {
  const after = new Map<string, string[]>();
  const predecessors = new Map<string, number>();
  for (const [older, newer] of order) {
    const successors = after.get(older) ?? [];
    successors.push(newer);
    after.set(older, successors);
    if (!predecessors.has(older)) predecessors.set(older, 0);
    predecessors.set(newer, (predecessors.get(newer) ?? 0) + 1);
  }
  const ready = [...predecessors.keys()].filter((id) => predecessors.get(id) === 0);
  while (ready.length) {
    const id = ready.pop()!;
    predecessors.delete(id);
    for (const successor of after.get(id) ?? []) {
      const remaining = predecessors.get(successor)! - 1;
      predecessors.set(successor, remaining);
      if (remaining === 0) ready.push(successor);
    }
  }
  return predecessors.size > 0;
}

/** #1801: A saved order links two different versions of its family and never leads back to a version. */
function validOrder(order: readonly (readonly [string, string])[], versions: ReadonlySet<string>): boolean {
  const linksOwnVersions = order.every(([older, newer]) =>
    older !== newer && versions.has(older) && versions.has(newer));
  return linksOwnVersions && !hasOrderCycle(order);
}

function validOutcome(line: z.infer<typeof outcome>): boolean {
  const input = new Set(line.input);
  if (input.size !== line.input.length || line.gone.some((id) => !input.has(id))
    || line.unresolvedComparisons?.some((id) => !input.has(id))
    || line.departureProof?.some(({ docId }) => !input.has(docId))) return false;
  const used = new Set<string>();
  for (const decision of line.families) {
    const versions = new Set(decision.versions.map(({ id }) => id));
    if (versions.size !== decision.versions.length) return false;
    if (decision.order && !validOrder(decision.order, versions)) return false;
    if (decision.latestVersionId && !versions.has(decision.latestVersionId)) return false;
    if (decision.lastCompleteVersionId && !decision.versions.some(({ id, completeness }) =>
      id === decision.lastCompleteVersionId && completeness === 'complete')) return false;
    if (decision.attachments?.some((id) => !input.has(id))) return false;
    for (const { renditions, id, attachments, backing } of decision.versions) {
      if (!renditions.includes(id) || attachments?.some((id) => !input.has(id))) return false;
      if (backing?.original && !input.has(backing.original)) return false;
      for (const member of renditions) {
        if (!input.has(member) || used.has(member)) return false;
        used.add(member);
      }
    }
  }
  const compared = new Set<string>();
  return line.comparisons.every(({ candidate, original, clean, renditions, bundle }) => {
    if (original && !input.has(original) || clean && !input.has(clean) || bundle && !input.has(bundle)) return false;
    const members = renditions ?? [candidate];
    if (members[0] !== candidate || new Set(members).size !== members.length) return false;
    if (members.some((member) => !input.has(member) || compared.has(member)
      || member === original || member === clean)) {
      return false;
    }
    for (const member of members) compared.add(member);
    return true;
  })
    && line.scores.every(([left, right]) => input.has(left) && input.has(right))
    && [...line.checkedPairs, ...line.checkedMeaning, ...line.comparisonCandidates].every(([left, right]) =>
      left !== right && input.has(left) && input.has(right));
}

const familyLine = z.discriminatedUnion('kind', [
  outcome.extend(header), batch.extend(header),
])
  .refine((line) => line.kind !== 'family' || validOutcome(line), 'Invalid family outcome membership');

export function parseFamilyLine(value: unknown): FamilyLine {
  return familyLine.parse(value);
}
