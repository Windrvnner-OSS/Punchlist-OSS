import { noted } from '../ports/errorNotes';
import { unreachable } from './aiFailure';
import type { Journal } from './documentJournal';
import {
  applyComparisons, checkAttachments, checkComparisons, partialAttachments,
  unresolvedComparisonPairs, type CheckedComparison,
} from './familyComparisons';
import type { Evidence } from './familyEvidence';
import { familyKey, type FamilyOutcome, type ScoreRows } from './familyJournal';
import {
  readComponent, restrictComponent,
  type Checked, type Component, type ReadPort,
} from './familyReads';
import {
  connectedComponents, currentScope, departureProof, familyFingerprint, familyViews, goneIds,
} from './familyResults';
import {
  canScoreRevision, groupRenditions, mergeDecisions, removeOverlaps, settleFamilies,
  PROVISIONAL_MEANING_AGREEMENT,
} from './familySettlement';
import { packSlices, readFamilySlice, type ComparisonProposal, type FamilySlice } from './familySlices';
import {
  candidatePairKey, type KnownMeaningScores, type MeaningCandidatePair as Pair,
  type MeaningPairScores,
} from './meaningSearch';

export { admittedFamilies, familyComponents, familyFingerprint, familyViews } from './familyResults';

// Task 8 measures the margin against false reopenings of checked outcomes.
const PROVISIONAL_MEANING_MARGIN = 0.05;

function acceptedEdges(families: FamilyOutcome['families']) {
  const membership = new Map(families.flatMap(({ versions }, family) =>
    versions.flatMap(({ renditions }) => renditions.map((id) => [id, family] as const))));
  return ([left, right]: Pair) => membership.has(left) && membership.get(left) === membership.get(right);
}

function hasSupportingRendition(
  [left, right]: Pair, outcome: FamilyOutcome, scores: ReadonlyMap<string, number>,
) {
  const versions = outcome.families.flatMap(({ versions }) => versions);
  const first = versions.find(({ renditions }) => renditions.includes(left));
  const second = versions.find(({ renditions }) => renditions.includes(right));
  if (!first || !second || first === second) return false;
  const from = new Set(first.renditions);
  const to = new Set(second.renditions);
  return outcome.checkedMeaning.some(([a, b]) => {
    const sameVersions = (from.has(a) && to.has(b)) || (from.has(b) && to.has(a));
    return sameVersions && (scores.get(candidatePairKey([a, b])) ?? -Infinity) >= PROVISIONAL_MEANING_AGREEMENT;
  });
}

export function familyScoreTrigger(
  outcome: FamilyOutcome, scores: ReadonlyMap<string, number>,
) {
  const pairs = outcome.checkedPairs;
  const previous = new Map(outcome.scores.map(([left, right, score]) => [candidatePairKey([left, right]), score]));
  const accepted = acceptedEdges(outcome.families);
  const permitted = new Set(outcome.checkedMeaning.map(candidatePairKey));
  return pairs.some((pair) => {
    const key = candidatePairKey(pair);
    const score = scores.get(key);
    const prior = previous.get(key);
    if (score === undefined || score === prior || !permitted.has(key)) return false;
    const cut = PROVISIONAL_MEANING_AGREEMENT;
    return accepted(pair) ? score < cut - PROVISIONAL_MEANING_MARGIN && (prior === undefined || prior >= cut)
      && !hasSupportingRendition(pair, outcome, scores)
      : score > cut + PROVISIONAL_MEANING_MARGIN && (prior === undefined || prior < cut);
  });
}

function scoreRows(pairs: readonly Pair[], scores: ReadonlyMap<string, number>): ScoreRows {
  return pairs.flatMap(([first, second]) => {
    const score = scores.get(candidatePairKey([first, second]));
    if (score === undefined || !Number.isFinite(score)) return [];
    return [first < second ? [first, second, score] : [second, first, score]];
  });
}

type Port = ReadPort & {
  score?(pairs: readonly Pair[], known: KnownMeaningScores): Promise<MeaningPairScores>;
  preferredMeaningModel?: string;
  claim(keys: string[]): Promise<string[]>;
  release(keys: string[]): Promise<void>;
  model(): Promise<{
    input: number; output: number; send: Parameters<typeof readFamilySlice>[1];
    recordInvented(handle: string, raw: string): void; retry?: Parameters<typeof readFamilySlice>[0]['retry'];
  }>;
};

type Prepared = {
  component: Component; unread: Evidence[];
  checked: Checked; scores: Map<string, number>; snapshot: ScoreRows;
  families: FamilyOutcome['families']; unclear: string[][];
  checkedMeaning: FamilyOutcome['checkedMeaning'];
  comparisonCandidates: FamilyOutcome['comparisonCandidates'];
  unresolvedComparisons: string[];
  canAttach: boolean;
  comparisons: ReturnType<typeof checkComparisons>['comparisons'];
};

function checkedGuards(component: Component, checked: Checked) {
  const high = new Map(component.pairs.map((pair) => [candidatePairKey(pair), 1]));
  const possible = settleFamilies(component.evidence, checked, high);
  const accepts = acceptedEdges(removeOverlaps(possible.decisions));
  const rendition = new Set(possible.versions.filter((ids) => ids.length === 2)
    .map(([left, right]) => candidatePairKey([left, right])));
  return component.pairs.filter((pair) => accepts(pair) && !rendition.has(candidatePairKey(pair)))
    .map(([left, right]): [string, string] => [left, right]);
}

function prepare(
  component: Component, checked: Checked, scores: Map<string, number>, unread: Evidence[],
  confirmed?: ReadonlySet<string>,
): Prepared {
  const snapshot = scoreRows(component.pairs, scores);
  const renditions = groupRenditions(component.evidence, checked);
  const { comparisons, marked } = checkComparisons(checked, renditions);
  const excluded = new Set([...marked, ...comparisons.map(({ read }) => read.doc.docId)]);
  const result = settleFamilies(component.evidence, checked, scores, { excluded, confirmed });
  const comparisonCandidates = new Set(result.comparisonPairs.map(([id]) => id));
  const families = removeOverlaps(result.decisions);
  const revisionIds = families.filter(({ versions }) => versions.length > 1);
  const settledIds = new Set(revisionIds.flatMap(({ versions }) => versions.flatMap(({ renditions }) => renditions)));
  const unclear = [...result.pending, ...result.groups.map(({ versions }) => versions.flat())]
    .map((ids) => ids.filter((id) => !settledIds.has(id) && !comparisonCandidates.has(id)))
    .filter((ids) => ids.length > 1);
  const unresolved = new Set([...excluded, ...comparisonCandidates]);
  const candidates = unresolvedComparisonPairs(component.pairs, unresolved);
  const open = candidates.filter(([id]) => !excluded.has(id));
  const canAttach = partialAttachments(checked, renditions)
    .some(({ read, clean }) => open.some(([id, side]) => id === read.doc.docId && side === clean));
  return {
    component, unread, checked, scores, snapshot, families, unclear, canAttach, comparisons,
    checkedMeaning: checkedGuards(component, checked),
    unresolvedComparisons: [...unresolved],
    comparisonCandidates: candidates,
  };
}

function publish(
  port: Port, view: ReturnType<typeof familyViews>, prepared: Prepared, extra: FamilyOutcome['families'] = [],
  attachments: CheckedComparison[] = [],
) {
  const { component, snapshot, families } = prepared;
  const { evidence, settled } = view(port.read());
  const current = currentScope(evidence, component.input);
  const fingerprint = familyFingerprint(component, snapshot);
  if (port.stopped() || !current || familyFingerprint(current, snapshot) !== fingerprint) return;
  const previous = settled.find((outcome) => familyKey(outcome.input) === component.key);
  const priorPairs = new Set(previous?.checkedPairs.map(candidatePairKey));
  if (previous && component.pairs.every((pair) => priorPairs.has(candidatePairKey(pair)))
    && !familyScoreTrigger(previous, prepared.scores)) return;
  const decisions = mergeDecisions(families, extra);
  const comparisons = extra.length ? recheckComparisons(prepared, decisions) : prepared.comparisons;
  const verified = new Map(comparisons.map((record) => [record.read.doc.docId, record]));
  for (const record of attachments) verified.set(record.read.doc.docId, record);
  const applied = applyComparisons([...verified.values()], decisions, prepared.checked, prepared.unread);
  const outcome = {
    kind: 'family' as const, input: component.input, fingerprint, ...applied, scores: snapshot,
    checkedPairs: component.pairs.map(([left, right]): [string, string] => [left, right]),
    checkedMeaning: prepared.checkedMeaning, comparisonCandidates: prepared.comparisonCandidates,
    unresolvedComparisons: prepared.unresolvedComparisons, gone: goneIds(component),
    departureProof: departureProof(component),
  };
  // #2098 Save the clean family's own evidence so later comparison reads cannot invalidate it.
  for (const family of decisions) {
    const ids = new Set(family.versions.flatMap(({ renditions }) => renditions));
    if (ids.size < 2 || ids.size === component.input.length) continue;
    const scope = restrictComponent(component, ids);
    const previous = settled.find((record) => familyKey(record.input) === familyKey(scope.input));
    if (previous && !familyScoreTrigger(previous, prepared.scores)) continue;
    const scores = scoreRows(scope.pairs, prepared.scores);
    port.append({
      kind: 'family', input: scope.input, fingerprint: familyFingerprint(scope, scores), scores,
      families: [family], comparisons: [], comparisonCandidates: [], gone: goneIds(scope),
      checkedPairs: scope.pairs.map(([left, right]) => [left, right]),
      checkedMeaning: prepared.checkedMeaning.filter((pair) => pair.every((id) => ids.has(id))),
      departureProof: departureProof(scope),
    });
  }
  port.append(outcome);
}

function recheckComparisons(prepared: Prepared, decisions: FamilyOutcome['families']) {
  const confirmed = new Set(decisions.flatMap(({ versions }) => versions.flatMap(({ renditions }) =>
    renditions.length === 2 ? [candidatePairKey([renditions[0], renditions[1]])] : [])));
  const renditions = groupRenditions(prepared.component.evidence, prepared.checked, { confirmed });
  return checkComparisons(prepared.checked, renditions).comparisons;
}

async function settleSlices(
  port: Port, view: ReturnType<typeof familyViews>, pending: Prepared[], split = true,
) {
  if (!pending.length || port.stopped()) return;
  const model = await port.model();
  const slices = packSlices({
    groups: pending.map(({ unclear, comparisonCandidates }) =>
      [...new Set([...unclear.flat(), ...comparisonCandidates.flat()])]),
    evidence: pending.flatMap(({ component }) => component.evidence),
    pairs: pending.flatMap(({ component, unclear }) => {
      const ids = new Set(unclear.flat());
      return component.pairs.filter((pair) => pair.every((id) => ids.has(id)));
    }),
    comparisonPairs: pending.flatMap(({ comparisonCandidates }) => comparisonCandidates),
    scores: pending[0].scores,
  }, model.input, model.output);
  const checked = pending.flatMap(({ checked }) => checked);
  const unserved = new Set(pending);
  const failures: FirstFailure = {};
  for (const slice of slices) {
    if (port.stopped()) break;
    const shown = new Set(slice.primary.values());
    const complete = pending.filter(({ unclear, comparisonCandidates }) =>
      [...unclear.flat(), ...comparisonCandidates.flat()].every((id) => shown.has(id)));
    if (!complete.length) continue;
    for (const item of complete) unserved.delete(item);
    await settleSlice(port, view, model, slice, complete, checked)
      .catch(keepFirstFailure(failures, 'settling one family slice'));
  }
  if (split && unserved.size && !port.stopped()) {
    for (const item of unserved) {
      await settleOversized(port, view, item).catch(keepFirstFailure(failures, 'settling one oversized family group'));
    }
  }
    if (failures.first) throw failures.first.error;
}

type FirstFailure = { first?: { error: unknown } };

// #2098 One slice, batch or group the model cannot answer must not stop the others. An unreachable service (sign-in,
// spend cap, outage, stop) ends the round at once; any other failure is noted and the first is thrown when the round
// has finished its other work, so a stop never hides it.
function keepFirstFailure(failures: FirstFailure, what: string) {
  return (error: unknown) => {
    if (unreachable(error)) throw error;
    noted(error, what);
    failures.first ??= { error };
  };
}

async function checkSliceAttachments(
  port: Port, complete: Prepared[], proposals: ComparisonProposal[], failed: Set<string>,
) {
  const attachments: CheckedComparison[] = [];
  for (const prepared of complete) {
    const selected = proposals.filter(({ candidate }) => prepared.component.input.includes(candidate));
    if (!selected.length) continue;
    const verified = await checkAttachments(port.sources, prepared.component, prepared.checked, selected);
    const candidates = new Set(verified.map(({ read }) => read.doc.docId));
    for (const { candidate } of selected) if (!candidates.has(candidate)) failed.add(candidate);
    attachments.push(...verified);
  }
  return attachments;
}

async function settleSlice(
  port: Port, view: ReturnType<typeof familyViews>, model: Awaited<ReturnType<Port['model']>>,
  slice: FamilySlice, complete: Prepared[], checked: Checked,
) {
  const inputs = complete.flatMap(({ component }) => component.input);
  const available = await port.available(inputs);
  if (available.size < inputs.length) {
    await settlePrepared(port, view, complete.flatMap((item) => narrower(item, available)));
    return;
  }
  const failed = new Set<string>();
  const result = await readFamilySlice({
    slice, checked, scores: complete[0].scores,
    checkComparisons: (proposals) => checkSliceAttachments(port, complete, proposals, failed),
    recordInvented: model.recordInvented, retry: model.retry,
  }, model.send);
  const availableAfter = await port.available(inputs);
  const keep = new Set([...availableAfter].filter((id) => !failed.has(id)));
  for (const current of complete.flatMap((item) => narrower(item, keep))) {
    const input = new Set(current.component.input);
    publish(port, view, current, result.families.filter(({ versions }) =>
      versions.every(({ renditions }) => renditions.every((id) => input.has(id)))),
    result.comparisons.filter(({ read, original, clean }) =>
      [read.doc.docId, original, clean].every((id) => !id || input.has(id))));
  }
}

function publishOversizedCleanGroups(port: Port, view: ReturnType<typeof familyViews>, item: Prepared) {
  for (const family of item.families) {
    const ids = new Set(family.versions.flatMap(({ renditions }) => renditions));
    if (ids.size === item.component.input.length) continue;
    for (const checked of narrower(item, ids)) publish(port, view, checked);
  }
}

// #2098 Pairs the model confirmed one at a time overlap, so none would show. When code settles the whole group with
// those pairs as confirmed, which still needs every pair of the group checked and agreeing, the group is one family.
function publishReconciledPairs(port: Port, view: ReturnType<typeof familyViews>, item: Prepared) {
  const input = new Set(item.component.input);
  const confirmed = new Set(view(port.read()).settled
    .filter((outcome) => outcome.input.length === 2 && outcome.input.every((id) => input.has(id))
      && outcome.families.some(({ versions }) => versions.length === 2))
    .map(({ input: pair }) => candidatePairKey([pair[0], pair[1]])));
  if (!confirmed.size || port.stopped()) return;
  const { component, checked, scores, unread } = item;
  publish(port, view, prepare(component, checked, scores, unread, confirmed));
}

// #2098 Only the serving model's limits split a slice. Disjoint pairs can share a prompt and settle independently.
async function settleOversized(port: Port, view: ReturnType<typeof familyViews>, item: Prepared) {
  const { component, checked, scores, unread } = item;
  publishOversizedCleanGroups(port, view, item);
  const positions = new Map(component.input.map((id, index) => [id, index]));
  const comparisons = new Map<string, Pair[]>();
  for (const pair of component.comparisons) {
    const key = candidatePairKey(pair);
    const sides = comparisons.get(key) ?? [];
    sides.push(pair);
    comparisons.set(key, sides);
  }
  const wanted = new Set(item.unclear.flat());
  const work = settlementWork(view(port.read()), scores);
  const batches = new Map<number, Prepared[]>();
  for (const pair of checked) {
    const ids = pair.map(({ doc }) => doc.docId);
    if (!ids.every((id) => wanted.has(id))) continue;
    const [left, right] = pair;
    const edge: Pair = [left.doc.docId, right.doc.docId];
    const scope = {
      key: familyKey(ids), input: ids, evidence: [left.doc, right.doc],
      pairs: [edge], comparisons: comparisons.get(candidatePairKey(edge)) ?? [],
    };
    if (!work.needsWork(scope)) continue;
    const index = (positions.get(ids[0])! + positions.get(ids[1])!) % positions.size;
    const batch = batches.get(index) ?? [];
    batch.push(prepare(scope, [pair], scores, unread));
    batches.set(index, batch);
  }
  const failures: FirstFailure = {};
  const settleBatch = (work: Prepared[]) => settleSlices(port, view, work, false)
    .catch(keepFirstFailure(failures, 'settling one oversized family batch'));
  for (const batch of batches.values()) {
    if (port.stopped()) break;
    const pending = batch.filter(({ unclear, canAttach }) => unclear.length || canAttach);
    for (const item of batch) if (!pending.includes(item)) publish(port, view, item);
    await settleBatch(pending);
  }
  // a pair batch that failed leaves the group pending, so a later round asks again
  if (!failures.first) publishReconciledPairs(port, view, item);
  for (const candidate of new Set(item.comparisonCandidates.map(([id]) => id))) {
    const ids = new Set(item.comparisonCandidates.filter(([id]) => id === candidate).flat());
    const [comparison] = narrower(item, ids);
    if (comparison?.canAttach) await settleBatch([comparison]);
  }
  if (failures.first) throw failures.first.error;
}

function sharedScores(journal: Journal) {
  return new Map([...journal.familyScores].map(([key, { score }]) => [key, score]));
}

function settlementWork(view: ReturnType<ReturnType<typeof familyViews>>, scores: Map<string, number>) {
  const covered = new Set<string>();
  const reconsider: FamilyOutcome[] = [];
  for (const outcome of view.settled) {
    for (const pair of outcome.checkedPairs) covered.add(candidatePairKey(pair));
    if (familyScoreTrigger(outcome, scores)) reconsider.push(outcome);
  }
  const needsWork = (component: Component) => component.pairs.some((pair) => !covered.has(candidatePairKey(pair)))
    || reconsider.some(({ input }) => input.every((id) => component.input.includes(id)));
  return { needsWork };
}

function readableGroups(component: Component, checked: Checked, keep: ReadonlySet<string>) {
  const scope = restrictComponent(component, keep);
  const pairs = checked.filter((pair) => pair.every(({ doc }) => keep.has(doc.docId)));
  const groups = connectedComponents(scope.evidence, scope.pairs, scope.comparisons);
  return groups.map((group) => ({
    group, checked: pairs.filter(([{ doc }]) => group.input.includes(doc.docId)),
  }));
}

function narrower(prepared: Prepared, keep: ReadonlySet<string>): Prepared[] {
  const { component, checked, scores, unread } = prepared;
  if (component.input.every((id) => keep.has(id))) return [prepared];
  const missing = component.evidence.filter(({ docId }) => !keep.has(docId));
  return readableGroups(component, checked, keep).map(({ group, checked }) =>
    prepare(group, checked, scores, [...unread, ...missing]));
}

async function settlePrepared(port: Port, view: ReturnType<typeof familyViews>, prepared: Prepared[]) {
  const pending: Prepared[] = [];
  for (const item of prepared) {
    if (port.stopped()) return;
    if (item.unclear.length || item.canAttach) pending.push(item);
    else publish(port, view, item);
  }
  await settleSlices(port, view, pending);
}

async function readCurrent(
  port: Port, whole: Component, needsRead: (component: Component) => boolean,
) {
  const live = whole.evidence.filter(({ gone }) => !gone).map(({ docId }) => docId);
  const available = await port.available(live);
  const component = restrictComponent(whole, available);
  if (!needsRead(component) || port.stopped()) return [];
  const { checked, pending } = await readComponent(port, component);
  const readable = new Set(checked.flatMap((pair) => pair.map(({ doc }) => doc.docId)));
  const visible = await port.available([...readable]);
  const keep = new Set([...visible].filter((id) => !pending.has(id)));
  const unread = whole.evidence.filter(({ docId, gone }) => !gone && !keep.has(docId));
  return readableGroups(component, checked, keep).map((group) => ({ ...group, unread }));
}

function needsMeaning(port: Port, journal: Journal, view: ReturnType<ReturnType<typeof familyViews>>) {
  if (!port.score) return () => false;
  const checked = new Set<string>();
  const permitted = new Set<string>();
  for (const outcome of view.settled) {
    for (const pair of outcome.checkedPairs) checked.add(candidatePairKey(pair));
    for (const pair of outcome.checkedMeaning) permitted.add(candidatePairKey(pair));
  }
  const preferred = port.preferredMeaningModel;
  const known = preferred ? journal.familyScoreModels.get(preferred) : journal.familyScores;
  return (pair: Pair) => {
    const key = candidatePairKey(pair);
    return !known?.has(key) && (!checked.has(key) || permitted.has(key));
  };
}

async function scoreReadable(port: Port, pairs: Pair[], journal: Journal) {
  const scored = pairs.length ? await port.score?.(pairs, journal.familyScoreModels) : undefined;
  if (!scored || port.stopped()) return;
  const existing = port.read().familyScoreModels.get(scored.model);
  const rows = scoreRows(pairs.filter((pair) => !existing?.has(candidatePairKey(pair))), scored.scores);
  if (rows.length) port.append({ kind: 'familyScores', model: scored.model, scores: rows });
}

async function settleClaimed(port: Port, view: ReturnType<typeof familyViews>, held: ReadonlySet<string>) {
  const journal = port.read();
  const current = view(journal);
  const work = settlementWork(current, sharedScores(journal));
  const needsScore = needsMeaning(port, journal, current);
  const readable: Awaited<ReturnType<typeof readCurrent>> = [];
  for (const departure of current.departures.values()) {
    const component = currentScope(current.evidence, departure.input);
    const whole = current.components.find(({ input }) => input.includes(departure.input[0]));
    if (port.stopped()) return;
    if (!component || !whole || !held.has('family:' + whole.key)) continue;
    port.append({
      ...departure, fingerprint: familyFingerprint(component, departure.scores),
      gone: goneIds(component), departureProof: departureProof(component),
    });
  }
  for (const component of current.components) {
    if (port.stopped()) return;
    if (held.has('family:' + component.key)) {
      readable.push(...await readCurrent(port, component, (scope) =>
        work.needsWork(scope) || scope.pairs.some(needsScore)));
    }
  }
  const possible: Pair[] = readable.flatMap(({ checked }) => checked.flatMap((pair) => {
    const edge: Pair = [pair[0].doc.docId, pair[1].doc.docId];
    return needsScore(edge) && canScoreRevision(pair) ? [edge] : [];
  }));
  await scoreReadable(port, possible, journal);
  const latest = port.read();
  const scores = sharedScores(latest);
  const workNow = settlementWork(view(latest), scores);
  const prepared = readable.filter(({ group }) => workNow.needsWork(group)).map(({ group, checked, unread }) => {
    const item = prepare(group, checked, scores, unread);
    // #2098 A pending neighbor cannot send a previously checked, unchanged group back to the model.
    item.unclear = item.unclear.filter((ids) => workNow.needsWork(restrictComponent(group, new Set(ids))));
    return item;
  });
  await settlePrepared(port, view, prepared);
}

export async function familyRound(port: Port, view: ReturnType<typeof familyViews>) {
  const initial = port.read();
  const first = view(initial);
  const work = settlementWork(first, sharedScores(initial));
  const needsScore = needsMeaning(port, initial, first);
  const departures = new Set([...first.departures.values()].map(({ input }) => input[0]));
  const candidates = first.components.filter((component) =>
    work.needsWork(component) || component.pairs.some(needsScore) || component.input.some((id) => departures.has(id)));
  if (!candidates.length || port.stopped()) return;
  const claims = await port.claim(candidates.map(({ key }) => 'family:' + key));
  try {
    await settleClaimed(port, view, new Set(claims));
  } finally {
    if (claims.length) await port.release(claims).catch((error) => noted(error, 'releasing family claims'));
  }
}
