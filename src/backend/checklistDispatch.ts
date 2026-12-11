import { expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import type { Cited, Sent } from './agentKit';
import { checklistSources } from './checklistEvidence';
import { heldChecklistSources } from './evidenceAvailability';
import { word } from './lenient';
import type { ActualReads, ChecklistAttemptPolicy, PlannedIds } from './checklistReadPolicy';
import type { Checked, Seen } from './ownReads';
import {
  linkComparisonUploadLoss, recordLiveLoss, uploadNotice, type ExcludedSources, type SourceLossLedger,
} from './checklistLosses';
import {
  correctionPreparation, extendPreparation, keyOf, preparedPresent, SOURCE_GONE, sourceKey,
  type Preparation, type SourceRef,
} from './presentSources';

/** #417: A dependent notice points to the failed clean upload without recording a second upload failure. */
function linkDroppedComparisons(preparation: Preparation, ledger: SourceLossLedger): void {
  for (const { dealId, rec, requires } of preparation.sources) {
    if (!requires) continue;
    const key = sourceKey(dealId, rec.docId);
    const clean = sourceKey(dealId, requires.docId);
    if (preparation.missing.has(key) && preparation.excluded?.has(clean)) {
      linkComparisonUploadLoss(ledger, key, requires.dependent, clean);
    }
  }
}

export type ChecklistDispatchSnapshot = {
  current: readonly Sent[];
  dispatchedKeys: ReadonlySet<string>;
  prerequisites: readonly SourceRef[];
  carried: ReadonlyMap<string, readonly Sent[]>;
};

/** #417: Keep only sources still shown after effective request confirmation. */
export function checklistDispatchSnapshot(
  items: readonly { id: string }[], current: readonly Sent[],
  carried: ReadonlyMap<string, readonly Sent[]>, preparation: Preparation,
): ChecklistDispatchSnapshot {
  const shown = ({ dealId, rec }: Sent) => preparedPresent(preparation, dealId, rec.docId)
    && !preparation.checklistMissing?.has(sourceKey(dealId, rec.docId));
  const shownCurrent = current.filter(shown);
  const shownCarry = new Map(items.map(({ id }) => [id, (carried.get(id) ?? []).filter(shown)]));
  const dispatchedKeys = new Set([...shownCurrent, ...[...shownCarry.values()].flat()].map(keyOf));
  const prerequisites = shownPrerequisites(preparation, dispatchedKeys);
  for (const source of prerequisites) dispatchedKeys.add(keyOf(source));
  return { current: shownCurrent, carried: shownCarry, dispatchedKeys, prerequisites };
}

/** #417: Keep the clean prerequisite only when its comparison survived dispatch. */
function shownPrerequisites(preparation: Preparation, shown: ReadonlySet<string>): SourceRef[] {
  return preparation.sources.flatMap((doc) => {
    const { dealId, requires } = doc;
    if (!requires || !shown.has(keyOf(doc)) || !preparedPresent(preparation, dealId, requires.docId)) return [];
    return [{ dealId, rec: { docId: requires.docId } }];
  });
}

export function recordChecklistReplyNotices(
  ledger: SourceLossLedger, lost: ReadonlySet<string>, reasons: ReadonlyMap<string, string>,
  selectedKeys: ReadonlySet<string>,
): void {
  for (const key of lost) {
    const reason = reasons.get(key);
    if (reason !== undefined && selectedKeys.has(key)) {
      recordLiveLoss(ledger, key, reason);
    }
  }
}

type ReplyLossProjection = {
  lost: ReadonlySet<string>;
  affected: ReadonlyMap<string, ReadonlySet<string>>;
};

function lostDispatchedKeys(dispatched: ReadonlySet<string>, surviving: ReadonlySet<string>) {
  return new Set([...dispatched].filter((key) => !surviving.has(key)));
}

/** #417: Losing an optional, uncited source does not invalidate a surviving verdict. */
export function projectChecklistReplyLoss(
  dispatched: ReadonlySet<string>, surviving: ReadonlySet<string>, rowKeys: PlannedIds,
): ReplyLossProjection {
  const lost = lostDispatchedKeys(dispatched, surviving);
  const affected = new Map<string, ReadonlySet<string>>();
  for (const [id, keys] of rowKeys) {
    const missing = new Set([...keys].filter((key) => lost.has(key)));
    if (missing.size) affected.set(id, missing);
  }
  return { lost, affected };
}

type ChecklistReplyCitations = {
  rows: () => readonly Record<string, unknown>[];
  resolve: (citation: Cited, shown: Sent[]) => Sent | undefined;
};

/** #417: Decode reply dependencies against only the handles the row could cite. */
export function citedChecklistKeys(
  rows: readonly Record<string, unknown>[], dispatchedFor: (id: string) => Sent[],
  resolve: ChecklistReplyCitations['resolve'],
): PlannedIds {
  const byRow = new Map<string, ReadonlySet<string>>();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || byRow.has(row.id)) continue;
    const result = word(row.result);
    const citations = result === 'ok' ? row.where : result === 'finding' ? row.sources : undefined;
    const shown = dispatchedFor(row.id);
    const keys = new Set<string>();
    if (Array.isArray(citations)) {
      for (const citation of citations) {
        if (!citation || typeof citation !== 'object') continue;
        const doc = resolve(citation, shown);
        if (doc) keys.add(keyOf(doc));
      }
    }
    byRow.set(row.id, keys);
  }
  return byRow;
}

/** #417: A verdict depends on the lost selection only when no own read survives. */
function addLostOwnDependencies(
  input: ChecklistChoices, snapshot: ChecklistDispatchSnapshot, id: string,
  dependencies: Set<string>, surviving?: ReadonlySet<string>,
) {
  if (!surviving || hasPresentOwnSource(input, id, [], input.priorReads?.get(id))) return;
  const own = checklistOwnKeys(input.planned.get(id), snapshot.current, snapshot.carried.get(id));
  if (own.some((key) => surviving.has(key))) return;
  for (const key of own) dependencies.add(key);
}

function replyDependencies(
  input: ChecklistChoices, snapshot: ChecklistDispatchSnapshot, required: PlannedIds,
  citations: ChecklistReplyCitations, surviving?: ReadonlySet<string>,
): PlannedIds {
  const choices = checklistChoices({ ...input, planned: required });
  const rows = citations.rows().filter((row) => typeof row?.id === 'string' && choices.has(row.id));
  const cited = citedChecklistKeys(rows,
    (id) => checklistSources(snapshot.current, snapshot.carried.get(id) ?? []), citations.resolve);
  for (const [id, keys] of cited) {
    const dependencies = choices.get(id)!;
    addLostOwnDependencies(input, snapshot, id, dependencies, surviving);
    for (const key of keys) {
      if (snapshot.dispatchedKeys.has(key)) dependencies.add(key);
    }
  }
  return choices;
}

export function checklistReplyLoss(
  input: ChecklistChoices & { ledger: SourceLossLedger }, snapshot: ChecklistDispatchSnapshot,
  surviving: readonly SourceRef[], attempt: ChecklistAttemptPolicy, citations: ChecklistReplyCitations,
): Map<string, Seen> | undefined {
  if (!attempt.recordReplyLossNotices && attempt.onReplyLoss !== 'withhold') return;
  const live = new Set(surviving.map(keyOf));
  const reasons = input.preparation.missing;
  const projection = attempt.onReplyLoss === 'withhold'
    ? projectChecklistReplyLoss(snapshot.dispatchedKeys, live,
      replyDependencies(input, snapshot, attempt.requiredPlaceIds ?? new Map(), citations,
        attempt.requireOwnSurvivor ? live : undefined))
    : undefined;
  if (attempt.recordReplyLossNotices) {
    const lost = projection?.lost ?? lostDispatchedKeys(snapshot.dispatchedKeys, live);
    const selected = new Set([...checklistChoices(input).values()].flatMap((keys) => [...keys]));
    recordChecklistReplyNotices(input.ledger, lost, reasons, selected);
  }
  return projection && withheldChecklistRows(projection, reasons);
}

/** #417: Seed affected verdicts before validation, so they cannot be accepted or replayed as cut. */
function withheldChecklistRows(projection: ReplyLossProjection, reasons: ReadonlyMap<string, string>) {
  const held = new Map<string, Seen>();
  for (const [id, keys] of projection.affected) {
    const reason = [...new Set([...keys].map((key) => reasons.get(key)))].filter(Boolean).join(' ');
    held.set(id, { kind: 'weak', away: true, why: reason, reason });
  }
  return held;
}

type ChecklistCorrectionInput = { requested: Sent[]; redo: ReadonlyMap<string, unknown> };

export type DispatchChecklistInput = {
  correction?: ChecklistCorrectionInput;
  items: ChecklistItem[];
  planned: ReadonlyMap<string, ReadonlySet<string>>;
  using: readonly Sent[];
  carried?: ReadonlyMap<string, readonly Sent[]>;
  priorReads?: ReadonlyMap<string, readonly Sent[]>;
  preparation: Preparation;
  ledger: SourceLossLedger;
  attempt: ChecklistAttemptPolicy;
  ask: (items: ChecklistItem[], using: readonly Sent[], attempt: ChecklistAttemptPolicy) => Promise<Checked>;
};

type ChecklistChoices = Pick<DispatchChecklistInput, 'items' | 'planned' | 'carried' | 'priorReads' | 'preparation'>;

function checklistChoices({ items, planned, carried, preparation }: ChecklistChoices) {
  return new Map(items.map(({ id }) => [id, new Set(preparation.sources.flatMap((doc) => {
    if (!planned.get(id)?.has(doc.rec.docId) && !carried?.get(id)?.some((source) => keyOf(source) === keyOf(doc))) {
      return [];
    }
    return [keyOf(doc), ...(doc.requires ? [sourceKey(doc.dealId, doc.requires.docId)] : [])];
  }))]));
}

/** #417: Own reads can survive an ordered split without appearing in the earlier citations. */
export function checklistPriorReads(
  items: readonly { id: string }[], reads: ActualReads | undefined, sent: ReadonlyMap<string, Sent> | undefined,
) {
  if (!reads || !sent) return;
  return new Map(items.map(({ id }) => [id, [...reads.get(id) ?? []].flatMap((docId) => {
    const source = sent.get(docId);
    return source ? [source] : [];
  })]));
}

/** #417: Peer files can support a verdict but cannot replace the row's entire selection. */
function checklistOwnKeys(
  planned: ReadonlySet<string> | undefined, current: readonly Sent[], carried: readonly Sent[] = [],
) {
  return [...current, ...carried].filter(({ rec }) => planned?.has(rec.docId)).map(keyOf);
}

function hasPresentOwnSource(
  input: ChecklistChoices, id: string, current: readonly Sent[], earlier?: readonly Sent[],
) {
  const keys = checklistOwnKeys(input.planned.get(id), current, earlier);
  return keys.some((key) => !input.preparation.missing.has(key) && !input.preparation.excluded?.has(key));
}

function activeChecklistRow(keys: ReadonlySet<string>, missing: ReadonlyMap<string, string>, preparation: Preparation) {
  return ![...keys].some((key) => missing.has(key)) || [...keys].some((key) => !missing.has(key)
    && !preparation.excluded?.has(key));
}

/** #417: Keep skipped rows in the reply with the exact source losses used on the stored line. */
function keepLostRows(
  items: readonly ChecklistItem[], choices: ReadonlyMap<string, ReadonlySet<string>>,
  ledger: SourceLossLedger, missing: ReadonlyMap<string, string>, seen: Checked,
  emptyCorrection?: { redo: ReadonlyMap<string, unknown>; excluded?: ExcludedSources },
): Checked {
  let out = seen;
  for (const { id } of items) {
    const excluded = emptyCorrection?.redo.has(id) ? emptyCorrection.excluded : undefined;
    const notices = [...choices.get(id)!].flatMap((key) => {
      const live = missing.has(key) ? (ledger.get(key) ?? []).filter((loss) => loss.kind === 'live') : [];
      return [...live, ...excluded?.get(key) ?? []].map(uploadNotice);
    });
    const reason = [...new Set(notices)].join(' ');
    if (!reason) continue;
    out ??= new Map<string, Seen>();
    out.set(id, { kind: 'weak', away: true, why: reason, reason });
  }
  return out;
}

function rememberDispatchLosses(
  preparation: Preparation, missing: Map<string, string>, owners: ReadonlySet<string>, ledger: SourceLossLedger,
): boolean {
  const before = missing.size;
  for (const [key, reason] of preparation.missing) {
    if (owners.has(key)) recordLiveLoss(ledger, key, reason);
    missing.set(key, reason);
  }
  return missing.size > before;
}

/** #417: Snapshot owned reads from the live attachments of this reply, not the planned pool. */
function captureChecklistReads(
  items: readonly ChecklistItem[], chosen: PlannedIds, seen: Checked,
): void {
  if (!seen?.sent) return;
  const reads = new Map<string, ReadonlySet<string>>();
  const shown = seen.sent.map(({ rec }) => rec.docId);
  for (const { id } of items) {
    const reply = seen.get(id);
    if (!reply || (reply.kind === 'weak' && (!reply.beforeCorrection || reply.away || reply.unasked))) continue;
    reads.set(id, new Set(shown.filter((docId) => chosen.get(id)?.has(docId))));
  }
  seen.readFor = reads;
}

// Dispatch and receipt capture share this identity-keyed marker. Cloning a Seen reply would silently lose its hold.
const correctionHolds = new WeakSet<Seen>();
// Dispatch and settlement share observed losses through the run ledger without extending its lifetime.
const correctionSources = new WeakMap<SourceLossLedger, Map<string, Set<string>>>();

export function correctionHeldSourceIds(ledger: SourceLossLedger, dealId: string, itemId: string): ReadonlySet<string> {
  return correctionSources.get(ledger)?.get(sourceKey(dealId, itemId)) ?? new Set();
}

/** #417: Attribute only observed losses to a held redo, not bare omissions. */
function recordCorrectionLoss(ledger: SourceLossLedger, preparation: Preparation, itemId: string, source: Sent) {
  const key = keyOf(source);
  const reason = preparation.missing.get(key);
  const excluded = preparation.excluded?.has(key);
  if (reason === undefined && !excluded) return;
  if (reason !== undefined && !excluded) recordLiveLoss(ledger, key, reason);
  const rows = correctionSources.get(ledger) ?? new Map<string, Set<string>>();
  const rowKey = sourceKey(source.dealId, itemId);
  rows.set(rowKey, new Set([...(rows.get(rowKey) ?? []), source.rec.docId]));
  correctionSources.set(ledger, rows);
}

export function isChecklistCorrectionHold(reply: Seen | undefined): boolean {
  return reply !== undefined && correctionHolds.has(reply);
}

/** #417: Admit a redo only if its explicit inputs requested in this unit can be read. */
function admitChecklistCorrection(input: DispatchChecklistInput): Map<string, Seen> {
  const held = new Map<string, Seen>();
  const { attempt, correction, items, preparation } = input;
  if (attempt.onReplyLoss !== 'withhold' || !correction) return held;
  const view = correctionPreparation(preparation, correction.requested, input.using);
  const using = input.using.filter((doc) => !view.missing.has(keyOf(doc)));
  for (const item of items) {
    if (!correction.redo.has(item.id)) continue;
    const required = attempt.requiredPlaceIds?.get(item.id);
    const expected = correction.requested.filter(({ rec }) => required?.has(rec.docId));
    const hold = heldChecklistSources([item], expected, using, view, true);
    if (!hold) continue;
    for (const source of expected.filter(({ rec }) => hold.away.includes(rec.docId))) {
      recordCorrectionLoss(input.ledger, preparation, item.id, source);
    }
    const reply = hold.get(item.id)!;
    correctionHolds.add(reply);
    held.set(item.id, reply);
  }
  return held;
}

export async function dispatchChecklistRows(input: DispatchChecklistInput): Promise<Checked> {
  const held = admitChecklistCorrection(input);
  if (!held.size) return dispatchAdmittedChecklistRows(input);
  const items = input.items.filter(({ id }) => !held.has(id));
  const seen = items.length ? await dispatchAdmittedChecklistRows({ ...input, items }) : null;
  if (!seen) return held;
  for (const [id, reply] of held) seen.set(id, reply);
  return seen;
}

/** #417: Rebuild a checklist ask only after a new chosen source is lost. */
async function dispatchAdmittedChecklistRows(input: DispatchChecklistInput): Promise<Checked> {
  const { items, using, preparation, ledger, ask, attempt } = input;
  const missing = new Map<string, string>();
  if (input.priorReads) extendPreparation(preparation, [...input.priorReads.values()].flat(), []);
  const choices = checklistChoices(input);
  const owners = new Set([...choices.values()].flatMap((keys) => [...keys]));
  rememberDispatchLosses(preparation, missing, owners, ledger);
  preparation.checklistMissing = missing;
  for (;;) {
    const viable = using.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
    const active = items.filter(({ id }) => attempt.requireOwnSurvivor
      ? hasPresentOwnSource(input, id, viable, input.priorReads?.get(id))
      : activeChecklistRow(choices.get(id)!, missing, preparation));
    if (!active.length || !viable.length) {
      // #417: A source-free correction must not become an ordinary unusable reply or trigger another tier.
      const emptyCorrection = !viable.length && attempt.onReplyLoss === 'withhold' && input.correction
        ? { redo: input.correction.redo, excluded: preparation.excluded } : undefined;
      return keepLostRows(items, choices, ledger, missing, null, emptyCorrection);
    }
    preparation.isolateOnMissing = owners;
    try {
      const seen = await ask(active, viable, attempt);
      captureChecklistReads(active, input.planned, seen);
      const held = items.filter((item) => !active.includes(item));
      return keepLostRows(held, choices, ledger, missing, seen);
    } catch (error) {
      expected(error, SOURCE_GONE);
      if (!rememberDispatchLosses(preparation, missing, owners, ledger)) throw error;
    } finally {
      linkDroppedComparisons(preparation, ledger);
    }
  }
}
