import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { Journal } from './documentJournal';
import type { familyReadRetries } from './documentReadRetry';
import { missingComparisonPages, unresolvedComparisonPairs } from './familyComparisons';
import type { Evidence } from './familyEvidence';
import type { FamilyObservation } from './familyJournal';
import { groupRenditions, readFamilyDocument, readFamilyPairs } from './familySettlement';
import type { MeaningCandidatePair as Pair } from './meaningSearch';

export type ReadPort = {
  read(): Journal;
  append(line: FamilyObservation): void;
  visible(ids: string[]): Promise<boolean>;
  sources: Parameters<typeof readFamilyPairs>[2];
  retries: ReturnType<typeof familyReadRetries>;
  stopped(): boolean;
};

export type Checked = Awaited<ReturnType<typeof readFamilyPairs>>;
export type FamilyEvidence = Evidence & { exhausted?: true };
export type Component = {
  key: string; input: string[]; evidence: FamilyEvidence[]; pairs: Pair[]; comparisons: Pair[];
};

export function evidenceFingerprint(doc: FamilyEvidence) {
  const { times: _times, firstSeen: _firstSeen, copies, properties, ...shared } = doc;
  const places = copies?.map(({ folder, rel, name }) => [folder, rel, name]);
  return [shared, places, properties && Object.entries(properties).sort(([a], [b]) => a < b ? -1 : 1)] as const;
}

export const memberMark = (doc: Evidence) => sha256(JSON.stringify(evidenceFingerprint(doc)));

export function readFingerprint({ exhausted: _exhausted, ...doc }: FamilyEvidence) {
  return memberMark(doc);
}

export function sharedReadFailures(components: Component[], failures: Journal['familyReadFailures']): Component[] {
  if (!failures.size) return components;
  return components.map((component) => ({
    ...component,
    evidence: component.evidence.map((doc) => failures.has(readFingerprint(doc)) ? { ...doc, exhausted: true } : doc),
  }));
}

export type MissingReads = Map<string, boolean>;

export async function readComponent(port: ReadPort, component: Component, missing: MissingReads) {
  const pages = new Map(component.evidence.map(({ docId, pages }) => [docId, pages]));
  const pageEvidence = new Set(component.comparisons.filter(([candidate, side]) => {
    const count = pages.get(candidate);
    const full = pages.get(side);
    return !!count && !!full && count < full;
  }).flat());
  async function read() {
    const checked = await readFamilyPairs(component.evidence, component.pairs, port.sources, pageEvidence);
    for (const { doc, text } of checked.flat()) {
      if (!text) missing.set(doc.docId, false);
    }
    if (missing.size) return;
    return { checked, renditions: groupRenditions(component.evidence, checked) };
  }
  const evidence = await read();
  if (!evidence) return;
  const nominated = new Set(evidence.renditions.comparisonPairs.map(([id]) => id));
  const neighbors = unresolvedComparisonPairs(component.pairs, nominated);
  if (!missingComparisonPages(evidence.checked, neighbors).size) return evidence;
  for (const [, side] of neighbors) pageEvidence.add(side);
  const rechecked = await read();
  if (!rechecked) return;
  for (const id of missingComparisonPages(rechecked.checked, neighbors)) missing.set(id, true);
  if (!missing.size) return rechecked;
}

// #2098 Count only reads of files still available here. Publish the exhausted fingerprint before settling.
export async function deferRead(
  port: ReadPort, component: Component, fingerprint: string, missing: MissingReads,
) {
  const visible = await port.visible(component.input);
  port.retries.defer(component.key, fingerprint, visible);
  if (!visible || port.stopped()) return;
  const shared = port.read().familyReadFailures;
  let exhausted = false;
  for (const doc of component.evidence) {
    const key = readFingerprint(doc);
    const pages = missing.get(doc.docId);
    if (pages === undefined) port.retries.readOk(key);
    else if (!shared.has(key) && port.retries.exhausted(key)) {
      noted(new Error('Family evidence read retries exhausted for ' + doc.docId), 'settling document families');
      port.append({ kind: 'familyReadFailure', fingerprint: key, needsPages: pages });
      exhausted = true;
    }
  }
  return exhausted;
}

// #2098 Restart probes keep the shared exclusion in force until a complete read succeeds.
export async function retryExhausted(port: ReadPort, component: Component, restartReads: Set<string>) {
  for (const doc of component.evidence) {
    if (!doc.exhausted || doc.gone || doc.readFailed) continue;
    const fingerprint = readFingerprint(doc);
    if (!restartReads.has(fingerprint) || !await port.visible([doc.docId])) continue;
    const pages = port.read().familyReadFailures.get(fingerprint);
    restartReads.delete(fingerprint);
    if (pages === undefined || port.stopped()) continue;
    const { text } = await readFamilyDocument(doc, port.sources, pages);
    if (text && (!pages || text.pages) && !port.stopped() && await port.visible([doc.docId])) {
      port.append({ kind: 'familyReadFailure', fingerprint, needsPages: null });
    }
  }
}
