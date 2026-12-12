import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { Journal } from './documentJournal';
import { onDealPlaces, placesMatching } from './documentPresence';
import type { familyReadRetries } from './documentReadRetry';
import {
  applyComparisons, checkAttachments, checkComparisons, missingComparisonPages, partialAttachments,
  unresolvedComparisonPairs, type CheckedComparison,
} from './familyComparisons';
import { evidenceOf, roomDateOrder, type Evidence } from './familyEvidence';
import { connectedRoots, proposeGroups } from './familyGroups';
import { familyKey, type FamilyObservation, type FamilyOutcome, type ScoreRows } from './familyJournal';
import {
  groupRenditions, mergeDecisions, readFamilyPairs, removeOverlaps, settleFamilies,
  PROVISIONAL_MEANING_AGREEMENT,
} from './familySettlement';
import { packSlices, readFamilySlice } from './familySlices';
import {
  candidatePairKey, mutualMeaningNeighbours, type KnownMeaningScores, type MeaningCandidatePair as Pair,
  type MeaningPairScores,
} from './meaningSearch';

type Component = { key: string; input: string[]; evidence: Evidence[]; pairs: Pair[]; comparisons: Pair[] };

// Task 8 measures the margin against false reopenings of checked outcomes.
const PROVISIONAL_MEANING_MARGIN = 0.05;

export function familyComponents(evidence: readonly Evidence[]): Component[] {
  const proposals = proposeGroups(evidence, noteLimit);
  const root = connectedRoots(proposals.pairs);
  const components = new Map<string, Component>();
  function component(id: string) {
    const key = root(id);
    const value = components.get(key) ?? { key: '', input: [], evidence: [], pairs: [], comparisons: [] };
    components.set(key, value);
    return value;
  }
  for (const pair of proposals.pairs) component(pair[0]).pairs.push(pair);
  for (const pair of proposals.comparisonPairs) component(pair[0]).comparisons.push(pair);
  for (const doc of [...evidence].sort((a, b) => a.docId < b.docId ? -1 : 1)) {
    const group = components.get(root(doc.docId));
    if (!group) continue;
    group.input.push(doc.docId);
    group.evidence.push(doc);
  }
  // Clique search discards the entire connected component when its work budget runs out (#2098).
  const grouped = new Set(proposals.groups.flat());
  for (const [key, group] of components) {
    if (!grouped.has(group.input[0])) {
      noteLimit(group.input);
      components.delete(key);
    } else group.key = familyKey(group.input);
  }
  return [...components.values()];
}

// #2098 Rebuilding the same family view must not repeat a failure log entry.
const notedLimits = new Set<string>();

function noteLimit(ids: string[], term?: string) {
  const key = sha256(JSON.stringify([term, ids]));
  if (notedLimits.has(key)) return;
  notedLimits.add(key);
  const detail = term === undefined
    ? 'left separate: ' + JSON.stringify(ids)
    : 'skipped word ' + JSON.stringify(term) + ' in ' + ids.length + ' documents';
  noted(new Error('Family work limit exceeded, ' + detail), 'grouping documents');
}

function evidenceFingerprint(doc: Evidence) {
  const { times: _times, firstSeen: _firstSeen, copies, properties, ...shared } = doc;
  const places = copies?.map(({ folder, rel, name }) => [folder, rel, name]);
  return [shared, places, properties && Object.entries(properties).sort(([a], [b]) => a < b ? -1 : 1)] as const;
}

export function familyFingerprint(component: Component, scores: ScoreRows, gone?: ReadonlySet<string>) {
  const { evidence, pairs, comparisons } = component;
  const inputs = evidence.map((doc) => evidenceFingerprint(gone ? { ...doc, gone: gone.has(doc.docId) } : doc));
  return sha256(JSON.stringify([inputs, pairs, comparisons, scores]));
}

function matchesOutcome(component: Component, outcome: FamilyOutcome): boolean {
  return outcome.fingerprint === familyFingerprint(component, outcome.scores);
}

export function admittedFamilies(
  components: readonly Component[], outcomes: Iterable<FamilyOutcome>, match = matchesOutcome,
) {
  const byKey = new Map(components.map((component) => [component.key, component]));
  const admitted = new Map<string, FamilyOutcome>();
  for (const outcome of outcomes) {
    const key = familyKey(outcome.input);
    const component = byKey.get(key);
    const prior = admitted.get(key);
    if (outcome.pending && prior && !prior.pending) continue;
    if (component && match(component, outcome)) admitted.set(key, outcome);
  }
  return [...admitted.values()];
}

function departureContent(doc: Evidence) {
  const [shared, , properties] = evidenceFingerprint(doc);
  const { folder: _folder, rel: _rel, name: _name, places: _places, gone: _gone, ...content } = shared;
  return sha256(JSON.stringify([content, properties]));
}

const placeMark = ({ folder, rel, name }: Pick<Evidence, 'folder' | 'rel' | 'name'>) =>
  sha256(JSON.stringify([folder, rel, name]));
const memberMark = (doc: Evidence) => sha256(JSON.stringify(evidenceFingerprint(doc)));

function departureProof(component: Component) {
  return component.evidence.map((doc) => ({
    docId: doc.docId, evidence: memberMark(doc), content: departureContent(doc),
    places: [doc, ...doc.copies ?? []].map(placeMark),
  }));
}

// A departure changes availability without invalidating the checked identity of unchanged content.
function matchesBeforeDeparture(journal: Journal, component: Component, outcome: FamilyOutcome) {
  const gone = new Set(outcome.gone);
  if (!component.evidence.some((doc) => doc.gone && !gone.has(doc.docId))) return false;
  if (outcome.fingerprint === familyFingerprint(component, outcome.scores, gone)) return true;
  const proof = new Map(outcome.departureProof?.map((member) => [member.docId, member]));
  return component.evidence.every((doc) => {
    const saved = proof.get(doc.docId);
    if (!saved) return false;
    if (!doc.gone || gone.has(doc.docId)) return saved.evidence === memberMark(doc);
    const history = journal.sight.get(doc.docId)?.places.values() ?? [];
    const departed = new Set([...history].filter(({ by }) => !by.size).map(placeMark));
    return saved.content === departureContent(doc) && saved.places.every((place) => departed.has(place));
  });
}

const goneIds = (component: Component) => component.evidence.filter(({ gone }) => gone).map(({ docId }) => docId);

function journalComponents(journal: Journal, folders?: string[] | null) {
  const kept = placesMatching(onDealPlaces(folders));
  const docs = new Map([...journal.docs].flatMap(([id, doc]) => {
    const [place, ...copies] = kept(doc);
    return place ? [[id, { ...doc, ...place, times: place.times, copies: copies.length ? copies : undefined }]] : [];
  }));
  const order = roomDateOrder({ docs, lastOrder: journal.lastOrder });
  const shared = { sight: journal.sight, closed: new Set<string>() };
  const evidence = [...docs.values()].flatMap((doc) =>
    doc.name && doc.hash ? [evidenceOf(doc, shared, order)!] : []);
  return familyComponents(evidence);
}

/** Rebuild membership from shared evidence before projecting it through any PC's visibility. */
export function familyViews() {
  const cache = new WeakMap<Journal, {
    order: number; familyOrder: number; scope: string; components: Component[]; outcomes: FamilyOutcome[];
    departures: Map<string, FamilyOutcome>; projected: FamilyOutcome[];
    decisions: FamilyOutcome['families'];
  }>();
  return (journal: Journal, folders?: string[] | null) => {
    const scope = JSON.stringify(folders ? [...folders].sort() : null);
    const saved = cache.get(journal);
    const sameDocs = saved?.scope === scope && saved.order === journal.lastOrder;
    if (sameDocs && saved.familyOrder === journal.lastFamilyOrder) return saved;
    const components = sameDocs ? saved.components : journalComponents(journal, folders);
    const records = [...journal.familyOutcomes.values()].flatMap((outcomes) => [...outcomes.values()]);
    const outcomes = admittedFamilies(components, records);
    const settled = byComponent(outcomes);
    const pending = components.filter(({ key }) => !settled.has(key));
    const departures = byComponent(admittedFamilies(pending, records,
      (component, outcome) => matchesBeforeDeparture(journal, component, outcome)));
    const projected = [...outcomes, ...departures.values()];
    const sameOutcomes = saved?.projected.length === projected.length
      && projected.every((outcome, index) => outcome === saved.projected[index]);
    const decisions = sameOutcomes ? saved.decisions : projected.flatMap(({ families }) => families);
    const view = {
      order: journal.lastOrder, familyOrder: journal.lastFamilyOrder, scope,
      components, outcomes, departures, projected, decisions,
    };
    cache.set(journal, view);
    return view;
  };
}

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
  component: Component, outcome: FamilyOutcome, scores: ReadonlyMap<string, number>,
) {
  const { pairs } = requiredEvidence(component);
  const mutual = mutualMeaningNeighbours(pairs, scores);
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
      : mutual.has(key) && score > cut + PROVISIONAL_MEANING_MARGIN && (prior === undefined || prior < cut);
  });
}

function scoreRows(pairs: readonly Pair[], scores: ReadonlyMap<string, number>): ScoreRows {
  return pairs.flatMap(([first, second]) => {
    const score = scores.get(candidatePairKey([first, second]));
    if (score === undefined || !Number.isFinite(score)) return [];
    return [first < second ? [first, second, score] : [second, first, score]];
  });
}

type Sources = Parameters<typeof readFamilyPairs>[2];
type Port = {
  read(): Journal;
  append(line: FamilyObservation): void;
  visible(ids: string[]): Promise<boolean>;
  sources: Sources;
  retries: ReturnType<typeof familyReadRetries>;
  score?(pairs: readonly Pair[], known: KnownMeaningScores): Promise<MeaningPairScores>;
  preferredMeaningModel?: string;
  claim(keys: string[]): Promise<string[]>;
  release(keys: string[]): Promise<void>;
  model(): Promise<{
    input: number; output: number; send: Parameters<typeof readFamilySlice>[1];
    recordInvented(handle: string): void; retry?: Parameters<typeof readFamilySlice>[0]['retry'];
  }>;
  stopped(): boolean;
};
type Checked = Awaited<ReturnType<typeof readFamilyPairs>>;
type Prepared = {
  whole: Component; component: Component;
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
  const possible = settleFamilies(component.evidence, checked, high, { mutualMeaning: new Set(high.keys()) });
  const accepts = acceptedEdges(removeOverlaps(possible.decisions));
  const rendition = new Set(possible.versions.filter((ids) => ids.length === 2)
    .map(([left, right]) => candidatePairKey([left, right])));
  return component.pairs.filter((pair) => accepts(pair) && !rendition.has(candidatePairKey(pair)))
    .map(([left, right]): [string, string] => [left, right]);
}

const sharedUnavailable = ({ readFailed, gone }: Evidence) => readFailed || gone;

// #2098 Shared read failures leave those files separate and every other pair eligible.
// Missing PC-local evidence defers the whole component and leaves its previous outcome untouched.
function requiredEvidence(component: Component): Component {
  const missing = new Set(component.evidence.filter(sharedUnavailable).map((doc) => doc.docId));
  if (!missing.size) return component;
  const kept = (id: string) => !missing.has(id);
  return {
    ...component, input: component.input.filter(kept), evidence: component.evidence.filter(({ docId }) => kept(docId)),
    pairs: component.pairs.filter((pair) => pair.every(kept)),
    comparisons: component.comparisons.filter((pair) => pair.every(kept)),
  };
}

async function prepare(
  port: Port, whole: Component, component: Component, scores: Map<string, number>,
): Promise<Prepared | undefined> {
  const snapshot = scoreRows(component.pairs, scores);
  const pages = new Map(component.evidence.map(({ docId, pages }) => [docId, pages]));
  const pageEvidence = new Set(component.comparisons.filter(([candidate, side]) => {
    const count = pages.get(candidate);
    const full = pages.get(side);
    return !!count && !!full && count < full;
  }).flat());
  async function read() {
    const reads = await readFamilyPairs(component.evidence, component.pairs, port.sources, pageEvidence);
    if (reads.some((pair) => pair.some(({ text }) => !text))) return;
    return { checked: reads, renditions: groupRenditions(component.evidence, reads) };
  }
  let evidence = await read();
  if (!evidence) return;
  const nominated = new Set(evidence.renditions.comparisonPairs.map(([id]) => id));
  const neighbors = unresolvedComparisonPairs(component.pairs, nominated);
  if (missingComparisonPages(evidence.checked, neighbors).size) {
    for (const [, side] of neighbors) pageEvidence.add(side);
    evidence = await read();
    if (!evidence) return;
  }
  const { checked, renditions } = evidence;
  if (missingComparisonPages(checked, neighbors).size) return;
  const { comparisons, marked } = checkComparisons(checked, renditions);
  const excluded = new Set([...marked, ...comparisons.map(({ read }) => read.doc.docId)]);
  const result = settleFamilies(component.evidence, checked, scores, { excluded });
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
    whole, component, checked, scores, snapshot, families, unclear, canAttach, comparisons,
    checkedMeaning: checkedGuards(component, checked),
    unresolvedComparisons: [...unresolved],
    comparisonCandidates: candidates,
  };
}

async function publish(
  port: Port, view: ReturnType<typeof familyViews>, prepared: Prepared, extra: FamilyOutcome['families'] = [],
  attachments: CheckedComparison[] = [],
) {
  const { whole: component, snapshot, families } = prepared;
  if (!await stillVisible(port, prepared)) return;
  const current = view(port.read()).components.find(({ key }) => key === component.key);
  const fingerprint = familyFingerprint(component, snapshot);
  if (port.stopped() || !current || familyFingerprint(current, snapshot) !== fingerprint) return;
  const decisions = mergeDecisions(families, extra);
  const comparisons = extra.length ? recheckComparisons(prepared, decisions) : prepared.comparisons;
  const verified = new Map(comparisons.map((record) => [record.read.doc.docId, record]));
  for (const record of attachments) verified.set(record.read.doc.docId, record);
  const unread = component.evidence.filter(sharedUnavailable);
  const applied = applyComparisons([...verified.values()], decisions, prepared.checked, unread);
  port.append({
    kind: 'family', input: component.input, fingerprint, ...applied, scores: snapshot,
    checkedMeaning: prepared.checkedMeaning, comparisonCandidates: prepared.comparisonCandidates,
    unresolvedComparisons: prepared.unresolvedComparisons, gone: goneIds(component),
    departureProof: departureProof(component),
  });
  port.retries.clear(component.key);
}

function recheckComparisons(prepared: Prepared, decisions: FamilyOutcome['families']) {
  const confirmed = new Set(decisions.flatMap(({ versions }) => versions.flatMap(({ renditions }) =>
    renditions.length === 2 ? [candidatePairKey([renditions[0], renditions[1]])] : [])));
  const renditions = groupRenditions(prepared.component.evidence, prepared.checked, { confirmed });
  return checkComparisons(prepared.checked, renditions).comparisons;
}

async function settleSlices(port: Port, view: ReturnType<typeof familyViews>, pending: Prepared[]) {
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
    scores: pending[0].scores, onWorkLimit: noteLimit,
  }, model.input, model.output);
  const checked = pending.flatMap(({ checked }) => checked);
  for (const slice of slices) {
    if (port.stopped()) return;
    const shown = new Set(slice.primary.values());
    const complete = pending.filter(({ unclear, comparisonCandidates }) =>
      [...unclear.flat(), ...comparisonCandidates.flat()].every((id) => shown.has(id)));
    if (!complete.length) continue;
    const visible = await Promise.all(complete.map((item) => stillVisible(port, item)));
    if (visible.some((open) => !open)) {
      await settleSlices(port, view, complete.filter((_, index) => visible[index]));
      continue;
    }
    const deferred = new Set<Prepared>();
    const result = await readFamilySlice({
      slice, checked, scores: pending[0].scores,
      checkComparisons: async (proposals) => {
        const attachments: CheckedComparison[] = [];
        for (const prepared of complete) {
          const selected = proposals.filter(({ candidate }) => prepared.component.input.includes(candidate));
          if (!selected.length) continue;
          const checked = await checkAttachments(port.sources, prepared.component, prepared.checked, selected);
          if (checked.length < selected.length) {
            deferred.add(prepared);
            port.retries.defer(prepared.whole.key, familyFingerprint(prepared.whole, prepared.snapshot), true);
          }
          attachments.push(...checked);
        }
        return attachments;
      },
      recordInvented: model.recordInvented, retry: model.retry,
    }, model.send);
    for (const prepared of complete) {
      if (deferred.has(prepared)) continue;
      const input = new Set(prepared.component.input);
      const attachments = result.comparisons.filter(({ read }) => input.has(read.doc.docId));
      await publish(port, view, prepared, result.families.filter(({ versions }) =>
        versions.every(({ renditions }) => renditions.every((id) => input.has(id)))), attachments);
    }
  }
}

function sharedScores(journal: Journal) {
  return new Map([...journal.familyScores].map(([key, { score }]) => [key, score]));
}

function byComponent(outcomes: readonly FamilyOutcome[]) {
  return new Map(outcomes.map((outcome) => [familyKey(outcome.input), outcome]));
}

async function stillVisible(port: Port, { whole, component, snapshot }: Prepared) {
  if (await port.visible(component.input)) return true;
  port.retries.defer(whole.key, familyFingerprint(whole, snapshot), false);
  return false;
}

async function readyComponent(port: Port, whole: Component, scores: Map<string, number>) {
  const component = requiredEvidence(whole);
  const visible = await port.visible(component.input);
  const fingerprint = familyFingerprint(whole, scoreRows(component.pairs, scores));
  if (!visible) port.retries.defer(whole.key, fingerprint, false);
  return visible && port.retries.ready(whole.key, fingerprint, true) ? component : undefined;
}

export async function familyRound(port: Port, view: ReturnType<typeof familyViews>) {
  const initial = port.read();
  const scores = sharedScores(initial);
  const preferred = port.preferredMeaningModel;
  const known = preferred ? initial.familyScoreModels.get(preferred) ?? new Set<string>() : scores;
  const needsScore = (pair: Pair) => !known.has(candidatePairKey(pair));
  const first = view(initial);
  const outcomes = byComponent(first.outcomes);
  const candidates = first.components.filter((component) => {
    const settled = outcomes.get(component.key);
    return !settled || familyScoreTrigger(component, settled, scores)
      || (!!port.score && requiredEvidence(component).pairs.some(needsScore));
  });
  const available: Component[] = [];
  port.retries.keep(new Set(candidates.map(({ key }) => key)));
  for (const component of candidates) {
    if (port.stopped()) return;
    const ready = await readyComponent(port, component, scores);
    if (ready) available.push(ready);
  }
  if (!available.length || port.stopped()) return;
  const claims = await port.claim(available.map(({ key }) => 'family:' + key));
  const held = new Set(claims);
  try {
    const mine = available.filter(({ key }) => held.has('family:' + key));
    const pairs = mine.flatMap(({ pairs }) => pairs).filter(needsScore);
    const scored = pairs.length ? await port.score?.(pairs, initial.familyScoreModels) : undefined;
    if (scored) {
      const existing = port.read().familyScoreModels.get(scored.model);
      const rows = scoreRows(pairs.filter((pair) => !existing?.has(candidatePairKey(pair))), scored.scores);
      if (rows.length && !port.stopped()) port.append({ kind: 'familyScores', model: scored.model, scores: rows });
    }
    const journal = port.read();
    const latest = sharedScores(journal);
    const currentView = view(journal);
    const currentOutcomes = byComponent(currentView.outcomes);
    const pending: Prepared[] = [];
    for (const component of currentView.components) {
      if (port.stopped()) return;
      if (!held.has('family:' + component.key)) continue;
      const current = currentOutcomes.get(component.key);
      if (current && !familyScoreTrigger(component, current, latest)) continue;
      const required = await readyComponent(port, component, latest);
      if (!required) continue;
      const departure = currentView.departures.get(component.key);
      if (departure) {
        port.append({
          ...departure, fingerprint: familyFingerprint(component, departure.scores),
          gone: goneIds(component), departureProof: departureProof(component),
        });
        port.retries.clear(component.key);
        continue;
      }
      const result = await prepare(port, component, required, latest);
      if (!result) {
        port.retries.defer(component.key, familyFingerprint(component, scoreRows(required.pairs, latest)), true);
        continue;
      }
      if (result.unclear.length || result.canAttach) pending.push(result);
      else await publish(port, view, result);
    }
    await settleSlices(port, view, pending);
  } finally {
    if (claims.length) await port.release(claims).catch((error) => noted(error, 'releasing family claims'));
  }
}
