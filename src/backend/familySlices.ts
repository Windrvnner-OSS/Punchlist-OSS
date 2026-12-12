import { chained } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { CheckedComparison } from './familyComparisons';
import type { Evidence } from './familyEvidence';
import { connectedRoots } from './familyGroups';
import { cleanFamilyDecision, settleFamilies } from './familySettlement';
import { isCutOff } from './limits';
import { candidatePairKey, type MeaningCandidatePair as Pair, mutualMeaningNeighbours } from './meaningSearch';
import { retrier, type RetryOptions } from './retry';

type Scope = 'full' | 'partial';
export type ComparisonProposal = { candidate: string; scope: Scope; original: string | null; clean: string | null };
type WorkLimit = { component: number; deal: number };
type UnclearGroups = {
  onWorkLimit?(ids: string[]): void;
  groups: readonly (readonly string[])[];
  evidence: readonly (Evidence | null)[];
  pairs: readonly Pair[];
  comparisonPairs: readonly Pair[];
  scores?: ReadonlyMap<string, number>;
};

type Component = { primary: string[]; ids: Set<string>; pairs: Pair[]; comparisons: Pair[] };

export type FamilySlice = {
  prompt: string;
  primary: ReadonlyMap<string, string>;
  handles: ReadonlyMap<string, string>;
  pairs: readonly Pair[];
  comparisonPairs: readonly Pair[];
  outputBytes: number;
  knownHandles: ReadonlySet<string>;
};

// Task 8 measures packing work and the components deferred at each provisional limit.
const PROVISIONAL_PACKING_WORK: WorkLimit = { component: 12_000, deal: 100_000 };

const promptStart = [
  'Identify revisions of the same document. Keep unclear cases separate.',
  'Use only shown primary handles and shown candidate pairs for families.',
  'Comparison files belong only in comparisons. A side can be null when unknown.',
  'Return one complete JSON object of this shape, with both arrays required:',
  '{"decisions":{"families":[["D1","D2"]],"comparisons":',
  '[{"candidate":"D3","scope":"full","original":null,"clean":"D2"}]}}',
  'Comparison scope is "full" or "partial" (changed pages only). Use only the shown candidate and side pairs.',
  'Each component permits at most as many family proposals as primary documents,',
  'and one comparison proposal per candidate and scope.',
  'Components:',
].join('\n') + '\n[';

function componentsOf(input: UnclearGroups, visible: (id: string) => boolean): Component[] {
  const pairs = input.pairs.filter((pair) => pair.every(visible));
  const comparisonPairs = input.comparisonPairs.filter((pair) => pair.every(visible));
  const nominated = new Set([...pairs.flat(), ...comparisonPairs.flat()]);
  const groups = input.groups.map((group) => group.filter((id) => nominated.has(id))).filter((ids) => ids.length);
  const links = groups.flatMap((ids) => ids.slice(1).map((id): Pair => [ids[0], id]));
  const root = connectedRoots([...links, ...comparisonPairs]);
  const components = new Map<string, Component>();
  for (const id of new Set(groups.flat())) {
    const key = root(id);
    const component = components.get(key) ?? { primary: [], ids: new Set(), pairs: [], comparisons: [] };
    component.primary.push(id);
    component.ids.add(id);
    components.set(key, component);
  }
  for (const pair of comparisonPairs) {
    const component = components.get(root(pair[0]));
    if (!component) continue;
    component.comparisons.push(pair);
    for (const id of pair) component.ids.add(id);
  }
  for (const pair of pairs) {
    const component = components.get(root(pair[0]));
    if (component?.ids.has(pair[0]) && component.ids.has(pair[1])) component.pairs.push(pair);
  }
  return [...components.values()];
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const replyEnvelope = bytes('{"decisions":{"families":[],"comparisons":[]}}\n```json\n\n```');

function fullReplyBytes(component: Component, handles: readonly string[]) {
  const longest = handles.at(-1)!;
  const family = JSON.stringify(component.primary.map(() => longest));
  const comparison = JSON.stringify({ candidate: longest, scope: 'partial', original: longest, clean: longest });
  const candidates = new Set(component.comparisons.map(([id]) => id));
  return component.primary.length * (bytes(family) + 1) + candidates.size * 2 * (bytes(comparison) + 1);
}

function prepareComponent(
  component: Component, evidence: ReadonlyMap<string, Evidence>, start: number, scores?: ReadonlyMap<string, number>,
) {
  const byId = new Map([...component.ids].map((id, index) => [id, 'D' + (start + index)]));
  const handle = (id: string) => byId.get(id)!;
  const docs = [...component.ids].map((id) => {
    const { docId, hash: _hash, ...signals } = evidence.get(id)!;
    return { handle: handle(docId), ...signals };
  });
  const text = JSON.stringify({
    primary: component.primary.map(handle),
    docs,
    pairs: component.pairs.map(([left, right]) => [handle(left), handle(right),
      scores?.get(candidatePairKey([left, right])) ?? null]),
    comparisonPairs: component.comparisons.map(([candidate, side]) => [handle(candidate), handle(side)]),
  });
  return { component, byId, text, inputBytes: bytes(text) + 1,
    outputBytes: fullReplyBytes(component, [...byId.values()]) };
}

type Prepared = ReturnType<typeof prepareComponent>;

function makeSlice(parts: Prepared[], outputBytes: number, knownHandles: Set<string>): FamilySlice {
  const handles = new Map(parts.flatMap(({ byId }) => [...byId].map(([id, handle]) => [handle, id] as const)));
  for (const handle of handles.keys()) knownHandles.add(handle);
  const primary = new Map(parts.flatMap(({ component, byId }) =>
    component.primary.map((id) => [byId.get(id)!, id] as const)));
  return {
    prompt: promptStart + parts.map(({ text }) => text).join(',') + ']',
    handles, primary, outputBytes, knownHandles,
    pairs: parts.flatMap(({ component }) => component.pairs),
    comparisonPairs: parts.flatMap(({ component }) => component.comparisons),
  };
}

/** Byte budgets conservatively estimate token usage and include the schema and comparison sides. */
export function packSlices(
  unclearGroups: UnclearGroups, inputLimit: number, outputLimit: number, workLimit = PROVISIONAL_PACKING_WORK,
): FamilySlice[] {
  const evidence = new Map(unclearGroups.evidence.flatMap((doc) => doc ? [[doc.docId, doc] as const] : []));
  const knownHandles = new Set<string>();
  const slices: FamilySlice[] = [];
  const inputEnvelope = bytes(promptStart) + 1;
  let parts: Prepared[] = [];
  let inputBytes = inputEnvelope;
  let outputBytes = replyEnvelope;
  let dealWork = workLimit.deal;
  let nextHandle = 1;
  for (const component of componentsOf(unclearGroups, (id) => evidence.has(id))) {
    const work = component.ids.size ** 2 + component.pairs.length + component.comparisons.length;
    if (work > dealWork || work > workLimit.component) {
      dealWork = Math.max(0, dealWork - work);
      unclearGroups.onWorkLimit?.([...component.ids]);
      continue;
    }
    dealWork -= work;
    const part = prepareComponent(component, evidence, nextHandle, unclearGroups.scores);
    if (inputEnvelope + part.inputBytes > inputLimit || replyEnvelope + part.outputBytes > outputLimit) continue;
    if (inputBytes + part.inputBytes > inputLimit || outputBytes + part.outputBytes > outputLimit) {
      slices.push(makeSlice(parts, outputBytes, knownHandles));
      parts = [];
      inputBytes = inputEnvelope;
      outputBytes = replyEnvelope;
    }
    parts.push(part);
    inputBytes += part.inputBytes;
    outputBytes += part.outputBytes;
    nextHandle += part.byId.size;
  }
  if (parts.length) slices.push(makeSlice(parts, outputBytes, knownHandles));
  return slices;
}

type CheckedPairs = Parameters<typeof settleFamilies>[1];
type SliceCheck = {
  slice: FamilySlice;
  checked: CheckedPairs;
  scores: ReadonlyMap<string, number>;
  checkComparisons(proposals: ComparisonProposal[]): Promise<CheckedComparison[]>;
  recordInvented(handle: string): void;
  retry?: RetryOptions;
};
type Reply = { text: string; interrupted?: boolean; reason?: string };

function objectWith(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseReply(reply: Reply, outputBytes: number) {
  if (reply.interrupted) throw new Error(reply.reason ?? 'Interrupted family slice reply');
  const text = reply.text.trim();
  if (bytes(text) > outputBytes) throw new Error('Family slice reply exceeds its budget');
  const fence = /^```(?:json)?\r?\n([\s\S]*)\r?\n```$/.exec(text);
  let value: unknown;
  try {
    value = JSON.parse(fence?.[1] ?? text);
  } catch (error) {
    throw chained('Invalid JSON in family slice reply', error);
  }
  if (!objectWith(value, ['decisions']) || !objectWith(value.decisions, ['families', 'comparisons'])) {
    throw new Error('Invalid family slice decision object');
  }
  const { families, comparisons } = value.decisions;
  if (!Array.isArray(families) || !Array.isArray(comparisons)) throw new Error('Invalid family slice decision arrays');
  return { families, comparisons };
}

function resolveHandle(context: SliceCheck, handle: unknown) {
  if (typeof handle !== 'string') throw new Error('Invalid family slice handle');
  const id = context.slice.handles.get(handle);
  if (id !== undefined) return id;
  if (!context.slice.knownHandles.has(handle)) context.recordInvented(handle);
  throw new Error('Family slice handle was not shown: ' + handle);
}

function checkComparison(
  context: SliceCheck, value: unknown, shown: ReadonlySet<string>,
): ComparisonProposal {
  if (!objectWith(value, ['candidate', 'scope', 'original', 'clean'])
    || (value.scope !== 'full' && value.scope !== 'partial')) {
    throw new Error('Invalid comparison proposal');
  }
  const candidate = resolveHandle(context, value.candidate);
  const original = value.original === null ? null : resolveHandle(context, value.original);
  const clean = value.clean === null ? null : resolveHandle(context, value.clean);
  const sides = [original, clean].filter((side) => side !== null);
  if (!sides.length || original === clean || sides.some((side) => !shown.has(JSON.stringify([candidate, side])))) {
    throw new Error('Comparison sides were not shown');
  }
  return { candidate, scope: value.scope, original, clean };
}

function checkFamily(
  context: SliceCheck, value: unknown, comparisons: ReadonlySet<string>, checked: CheckedPairs,
  mutualMeaning: ReadonlySet<string>,
) {
  if (!Array.isArray(value) || value.length < 2) throw new Error('Invalid family proposal');
  const ids = new Set(value.map((handle) => {
    const id = resolveHandle(context, handle);
    if (!context.slice.primary.has(handle) || comparisons.has(id)) throw new Error('Ineligible family member');
    return id;
  }));
  if (ids.size !== value.length) throw new Error('Repeated family member');
  const witnesses = checked.filter((pair) => pair.every(({ doc }) => ids.has(doc.docId)));
  const evidence = new Map(witnesses.flatMap((pair) => pair.map(({ doc }) => [doc.docId, doc] as const)));
  const confirmed = new Set(witnesses.map(([a, b]) => candidatePairKey([a.doc.docId, b.doc.docId])));
  const result = settleFamilies([...evidence.values()], witnesses, context.scores, {
    confirmed, mutualMeaning,
  });
  const wholeFamily = result.groups.find(({ versions, status }) =>
    status === 'family' && versions.flat().length === ids.size);
  const wholeVersion = result.versions.find((version) => version.length === ids.size);
  if (wholeFamily) return cleanFamilyDecision(wholeFamily.versions, wholeFamily.latest);
  if (wholeVersion) return cleanFamilyDecision([wholeVersion], wholeVersion[0]);
  throw new Error('Family proposal lacks checked revision or rendition evidence');
}

function separateOverlaps(families: ReturnType<typeof checkFamily>[]) {
  const idsOf = (family: ReturnType<typeof checkFamily>) => family.versions.flatMap(({ renditions }) => renditions);
  const unique = [...new Map(families.map((family) => [JSON.stringify(idsOf(family).sort()), family])).values()];
  const counts = new Map<string, number>();
  for (const family of unique) {
    for (const id of idsOf(family)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return unique.filter((family) => idsOf(family).every((id) => counts.get(id) === 1));
}

async function validateReply(context: SliceCheck, reply: Reply) {
  const proposed = parseReply(reply, context.slice.outputBytes);
  const shown = new Set(context.slice.pairs.map(candidatePairKey));
  const shownComparisons = new Set(context.slice.comparisonPairs.map((pair) => JSON.stringify(pair)));
  const comparisons = proposed.comparisons.map((record) => checkComparison(context, record, shownComparisons));
  const compared = new Set(context.slice.comparisonPairs.map(([id]) => id));
  const checked = context.checked.filter(([a, b]) => shown.has(candidatePairKey([a.doc.docId, b.doc.docId])));
  const mutual = mutualMeaningNeighbours(context.slice.pairs, context.scores);
  const families = proposed.families.map((record) => checkFamily(context, record, compared, checked, mutual));
  return { families: separateOverlaps(families), comparisons: await context.checkComparisons(comparisons) };
}

/** Return an outcome only after every record is validated in the same successful attempt. */
export async function readFamilySlice(context: SliceCheck, send: (prompt: string) => Promise<Reply>) {
  const attempt = await retrier(context.retry)(async () => {
    let reply: Reply;
    try {
      reply = await send(context.slice.prompt);
    } catch (error) {
      if (!isCutOff(error)) throw error;
      // Treat a cutoff as an unusable reply so the retry policy can replay the whole slice.
      noted(error, 'reading complete family slice reply');
      return { cutoff: chained('Incomplete family slice reply', error) };
    }
    return { outcome: await validateReply(context, reply) };
  }, (result) => !!result.cutoff);
  if (attempt.cutoff) throw attempt.cutoff;
  return attempt.outcome;
}
