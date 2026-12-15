import { sha256 } from '../domain/sha256';
import type { Journal } from './documentJournal';
import { onDealPlaces, placesMatching } from './documentPresence';
import { paged } from './documentVerifiedReads';
import { evidenceOf, roomDateOrder, type Evidence } from './familyEvidence';
import { connectedRoots, proposeGroups } from './familyGroups';
import { familyKey, type FamilyOutcome, type ScoreRows } from './familyJournal';
import { orderReduction } from './familyOrder';
import { evidenceFingerprint, memberMark, orderRanks, type Component } from './familyReads';
import { candidatePairKey, type MeaningCandidatePair as Pair } from './meaningSearch';

export function familyComponents(evidence: readonly Evidence[]): Component[] {
  const eligible = evidence.filter(({ name }) => paged(name));
  const { pairs, comparisonPairs } = proposeGroups(eligible);
  return connectedComponents(eligible, pairs, comparisonPairs);
}

export function connectedComponents(evidence: Evidence[], pairs: Pair[], comparisons: Pair[]): Component[] {
  const root = connectedRoots(pairs);
  const components = new Map<string, Component>();
  function component(id: string) {
    const key = root(id);
    const value = components.get(key) ?? { key: '', input: [], evidence: [], pairs: [], comparisons: [] };
    components.set(key, value);
    return value;
  }
  for (const pair of pairs) component(pair[0]).pairs.push(pair);
  for (const pair of comparisons) component(pair[0]).comparisons.push(pair);
  for (const doc of evidence.sort((a, b) => a.docId < b.docId ? -1 : 1)) {
    const group = components.get(root(doc.docId));
    if (!group) continue;
    group.input.push(doc.docId);
    group.evidence.push(doc);
  }
  for (const group of components.values()) group.key = familyKey(group.input);
  return [...components.values()];
}

type Scope = Pick<Component, 'evidence'>;

export function familyFingerprint(component: Scope, scores: ScoreRows, gone?: ReadonlySet<string>) {
  const { evidence } = component;
  const inputs = evidence.map((doc) => evidenceFingerprint(gone ? { ...doc, gone: gone.has(doc.docId) } : doc));
  return sha256(JSON.stringify([inputs, orderRanks(evidence), scores]));
}

function matchesOutcome(component: Scope, outcome: FamilyOutcome): boolean {
  return outcome.fingerprint === familyFingerprint(component, outcome.scores);
}

export function admittedFamilies(
  components: readonly Component[], outcomes: Iterable<FamilyOutcome>, match = matchesOutcome,
  evidence = new Map(components.flatMap(({ evidence }) => evidence.map((doc) => [doc.docId, doc] as const))),
) {
  const admitted = new Map<string, FamilyOutcome>();
  for (const outcome of outcomes) {
    const scope = currentScope(evidence, outcome.input);
    if (scope && match(scope, outcome)) admitted.set(familyKey(outcome.input), outcome);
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
export function departureProof(component: Scope) {
  return component.evidence.map((doc) => ({
    docId: doc.docId, evidence: memberMark(doc), content: departureContent(doc),
    places: [doc, ...doc.copies ?? []].map(placeMark),
  }));
}

// A departure changes availability without invalidating the checked identity of unchanged content.
function matchesBeforeDeparture(journal: Journal, component: Scope, outcome: FamilyOutcome) {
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

export const goneIds = (component: Scope) => component.evidence.filter(({ gone }) => gone).map(({ docId }) => docId);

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
  const components = familyComponents(evidence);
  return { components, evidence: new Map(evidence.map((doc) => [doc.docId, doc])) };
}

/** Rebuild membership from shared evidence before projecting it through any PC's visibility. */
export function familyViews() {
  type View = {
    order: number; familyOrder: number; scope: string; components: Component[]; outcomes: FamilyOutcome[];
    evidence: Map<string, Evidence>; settled: FamilyOutcome[];
    departures: Map<string, FamilyOutcome>; projected: FamilyOutcome[];
    decisions: FamilyOutcome['families'];
  };
  const cache = new WeakMap<Journal, View>();
  return (journal: Journal, folders?: string[] | null) => {
    const scope = JSON.stringify(folders ? [...folders].sort() : null);
    const saved = cache.get(journal);
    const sameDocs = saved?.scope === scope && saved.order === journal.lastOrder;
    if (sameDocs && saved.familyOrder === journal.lastFamilyOrder) return saved;
    const { components, evidence } = sameDocs ? saved : journalComponents(journal, folders);
    const records = [...journal.familyOutcomes.values()].flatMap((outcomes) => [...outcomes.values()]);
    const outcomes = admittedFamilies(components, records, matchesOutcome, evidence);
    const settled = byComponent(outcomes);
    const departures = byComponent(admittedFamilies(components, records, (component, outcome) =>
      !settled.has(familyKey(outcome.input)) && matchesBeforeDeparture(journal, component, outcome), evidence));
    const projected = projectOutcomes([...outcomes, ...departures.values()]);
    const sameOutcomes = saved?.projected.length === projected.length
      && projected.every((outcome, index) => outcome === saved.projected[index]);
    const decisions = sameOutcomes ? saved.decisions : projected.flatMap(({ families }) => families);
    const view = {
      order: journal.lastOrder, familyOrder: journal.lastFamilyOrder, scope,
      components, evidence, outcomes: departures.size ? projectOutcomes(outcomes) : projected,
      settled: outcomes, departures, projected, decisions,
    };
    cache.set(journal, view);
    return view;
  };
}

function byComponent(outcomes: readonly FamilyOutcome[]) {
  return new Map(outcomes.map((outcome) => [familyKey(outcome.input), outcome]));
}

export function currentScope(evidence: ReadonlyMap<string, Evidence>, ids: readonly string[]) {
  const members = [...ids].sort().flatMap((id) => evidence.get(id) ?? []);
  if (members.length === ids.length) return { evidence: members };
}

const sameComparison = (left: FamilyOutcome['comparisons'][number], right: FamilyOutcome['comparisons'][number]) =>
  left.candidate === right.candidate && left.scope === right.scope && left.original === right.original
  && left.clean === right.clean;

type Family = FamilyOutcome['families'][number];
const familyDocs = (family: Family) => family.versions.flatMap(({ renditions }) => renditions);
const versionShape = (family: Family) => JSON.stringify(family.versions.map(({ id, renditions }) => [id, renditions]));
const orderShape = (family: Family) => JSON.stringify(orderReduction(family.order));

// The checked drafts, their order and latest version; attachments differ between PCs without disagreement.
const familyShape = (family: Family) => JSON.stringify([
  versionShape(family), family.latestVersionId, family.lastCompleteVersionId, orderShape(family),
]);

// #1801: The overlap check needs both outcomes when the same versions have different checked order.
function disagreesOnOrder(left: FamilyOutcome, right: FamilyOutcome): boolean {
  const orders = new Map(left.families.map((family) => [versionShape(family), orderShape(family)]));
  return right.families.some((family) => {
    const savedOrder = orders.get(versionShape(family));
    return savedOrder !== undefined && savedOrder !== orderShape(family);
  });
}

function hasVerifiedFamily(superset: FamilyOutcome, outcome: FamilyOutcome) {
  if (disagreesOnOrder(superset, outcome)) return false;
  // #2098 A wider outcome cannot replace a checked comparison it no longer holds.
  if (!outcome.comparisons.every((kept) => superset.comparisons.some((other) => sameComparison(other, kept)))) {
    return false;
  }
  if (outcome.comparisons.length) return true;
  return outcome.families.every(({ versions }) => superset.families.some((family) =>
    versions.every(({ renditions }) => family.versions.some((version) =>
      renditions.every((id) => version.renditions.includes(id))))));
}

function mergedAttachments(families: readonly Family[]): Family {
  const [first] = families;
  if (families.length === 1) return first;
  return {
    ...first,
    versions: first.versions.map((version, index) => {
      const attachments = [...new Set(families.flatMap((family) => family.versions[index].attachments ?? []))];
      return attachments.length ? { ...version, attachments } : version;
    }),
  };
}

// #2098 PCs that each see part of a room can verify families that share a draft without either containing the other.
// Without one PC reading both, that is not high accuracy, so the overlapping families are left out until one does.
// The same checked family from several PCs is one family, with every PC's attachments.
function withoutOverlaps(outcomes: FamilyOutcome[]) {
  const owners = new Map<string, Set<string>>();
  const equal = new Map<string, Family[]>();
  for (const outcome of outcomes) {
    for (const family of outcome.families) {
      const shape = familyShape(family);
      equal.set(shape, [...equal.get(shape) ?? [], family]);
      for (const id of familyDocs(family)) owners.set(id, (owners.get(id) ?? new Set()).add(shape));
    }
  }
  const contested = (family: Family) => familyDocs(family).some((id) => owners.get(id)!.size > 1);
  const shown = new Set<string>();
  return outcomes.map((outcome) => {
    const families = outcome.families.filter((family) => !contested(family)).flatMap((family) => {
      const shape = familyShape(family);
      if (shown.has(shape)) return [];
      shown.add(shape);
      return [mergedAttachments(equal.get(shape)!)];
    });
    // Keep the saved outcome itself when nothing changed, so projections stay comparable by identity.
    const unchanged = families.length === outcome.families.length
      && families.every((family, index) => family === outcome.families[index]);
    return unchanged ? outcome : { ...outcome, families };
  });
}

// #2098 Checking a wider scope cannot supersede an independently verified family with an unclear result.
export function projectOutcomes(outcomes: FamilyOutcome[]) {
  return withoutOverlaps(supersededOutcomes(outcomes));
}

function supersededOutcomes(outcomes: FamilyOutcome[]) {
  type Saved = { outcome: FamilyOutcome; ids: Set<string>; pairs: Set<string> };
  const supersets = new Map<string, Saved[]>();
  return [...outcomes].sort((left, right) => right.input.length - left.input.length).filter((outcome) => {
    const { input, checkedPairs } = outcome;
    const pairs = checkedPairs.map(candidatePairKey);
    if (supersets.get(input[0])?.some((group) => input.every((id) => group.ids.has(id))
      && pairs.every((pair) => group.pairs.has(pair)) && hasVerifiedFamily(group.outcome, outcome))) return false;
    const members = { outcome, ids: new Set(input), pairs: new Set(pairs) };
    for (const id of input) {
      const previous = supersets.get(id) ?? [];
      previous.push(members);
      supersets.set(id, previous);
    }
    return true;
  });
}
