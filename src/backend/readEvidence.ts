import { control, SERVICE } from '../control';
import { chained, expected } from '../domain/errors';
import { fail, ok, resultError, type Failure, type Result } from '../domain/result';
import { splitBatch } from './agentBatches';
import type { DealDoc, Sent } from './agentKit';
import { asData } from './documentData';
import { interleave } from './meaningRanking';
import type { DocRecord } from './documents';
import { isTooLong } from './limits';
import { evidenceNotices, requirePresentEvidence, requireResolvedEvidence } from './evidenceAvailability';
import { failure } from './aiFailure';
import { selectComparisonEvidence } from './comparisonEvidence';
import type { EvidenceDocuments } from './evidenceSelection';
import type { ConfirmPresent, MissingSource } from './presentSources';
import { memoSourceIds, type MemoFinding } from './memoStages';
import { reassessmentBatches, type ReadAgain } from './reassessReads';

type ReadReply<T> = { reply: Record<string, unknown>; sent: Sent[]; original?: T };
type ReadEvidence<T> = (
  ask: string, required: ReadonlySet<string>, must: string[], page?: DealDoc[], again?: ReadAgain,
) => Promise<Result<ReadReply<T>>>;

type EvidenceRead<T> = {
  docs: EvidenceDocuments & { confirmPresent?: ConfirmPresent };
  dealId: string;
  explicit: string[];
  ask: string;
  width: number;
  clean: Map<string, DocRecord>;
  pairs: ReadonlyMap<string, string | null | false>;
  note: MissingSource;
  notice?: (departed: string[]) => void;
  again?: ReadAgain;
  read: ReadEvidence<T>;
};

/** #417: Explicit reads retain every source through initial selection, follow-ups, and refusals. */
export async function readWithEvidence<T>(input: EvidenceRead<T>): Promise<Result<ReadReply<T>>> {
  const { docs, dealId, explicit, note, width, clean, pairs, ask, again, read } = input;
  try {
    const selected = selectComparisonEvidence(docs, dealId, explicit, [], pairs, width);
    const departed = requireResolvedEvidence(dealId, selected.unresolved, note, input.notice);
    const ids = selected.records.map(({ docId }) => docId);
    const required = new Set(ids);
    if (!ids.length) return fail({ kind: 'failed', message: departed.join(' ') });
    const confirm = () => requirePresentEvidence(docs.confirmPresent, dealId, ids, note, selected.describeMissing);
    await confirm();
    const batches = reassessmentBatches(selected.records.map((rec) => ({ dealId, rec })), clean, width);
    if (batches.length === 1) {
      try {
        const result = await read(ask, required, ids, undefined, again);
        if (result.ok) await confirm();
        return result;
      } catch (error) {
        if (!isTooLong(error)) throw error;
        const split = splitBatch(batches[0]);
        if (!split.length) throw chained(selected.records.map(({ name }) => name).join(', '), error);
        expected(error, 'toolong');
        batches.splice(0, 1, ...split);
      }
    }
    const result = await readEvidenceBatches(input, batches, required);
    if (result.ok) await confirm();
    return result;
  } catch (error) {
    return failure(error, 'The documents could not be read');
  }
}

async function readEvidenceBatches<T>(
  { ask, read, again }: EvidenceRead<T>, batches: ReturnType<typeof reassessmentBatches>, required: ReadonlySet<string>,
): Promise<Result<ReadReply<T>>> {
  const sent = new Map<string, Sent>();
  let current: ReadReply<T> | undefined;
  for (let batch = batches.shift(); batch; batch = batches.shift()) {
    const carried = current ? `${ask}\n\n${asData(JSON.stringify(current.reply))}` : ask;
    try {
      const result = await read(carried, required, [], batch.recs, again && { ...again, earlier: [...sent.values()] });
      if (!result.ok) return result;
      current = rememberRead(result.value, sent);
    } catch (error) {
      if (!isTooLong(error)) throw error;
      const split = splitBatch(batch);
      if (!split.length) throw chained(batch.recs.map(({ rec }) => rec.name).join(', '), error);
      expected(error, 'toolong');
      batches.unshift(...split);
    }
  }
  return current ? ok({ ...current, sent: [...sent.values()] }) : fail({
    kind: 'failed', message: 'The documents for this could not be opened on this PC',
  });
}

function rememberRead<T>(value: ReadReply<T>, sent: Map<string, Sent>) {
  for (const doc of value.sent) sent.set(doc.rec.docId, doc);
  return value;
}

/** #417: All ratings in a memo share one presence walk over their explicit evidence. */
export async function memoEvidenceAvailable(
  docs: EvidenceRead<unknown>['docs'], dealId: string, findings: MemoFinding[], note: MissingSource,
  notice: (reasons: string[]) => void, pairs: EvidenceRead<unknown>['pairs'],
) {
  const explicit = memoSourceIds(findings);
  if (!explicit.length) return findings;
  const selected = selectComparisonEvidence(docs, dealId, explicit, [], pairs, Infinity);
  const { departed, held } = evidenceNotices(dealId, selected.unresolved, note);
  const ids = selected.records.map(({ docId }) => docId);
  const checked = ids.length ? await docs.confirmPresent?.(dealId, ids) : undefined;
  const missing = checked?.missing ?? [];
  for (const source of missing) note({ dealId, rec: source }, source.reason);
  notice([...departed, ...held, ...missing.map(({ docId, reason }) => selected.describeMissing(docId, reason))]);
  const present = new Set(checked?.present ?? ids);
  const left = new Set(selected.unresolved.filter(({ kind }) => kind === 'departed').map(({ docId }) => docId));
  const planned = new Set(ids);
  return findings.filter((finding) => {
    const required = memoSourceIds([finding]).flatMap((id) => {
      const clean = planned.has(id) && pairs.get(id);
      return clean ? [id, clean] : [id];
    });
    return !required.length || (required.some((id) => present.has(id))
      && required.every((id) => present.has(id) || left.has(id)));
  });
}

type ReadFollowUp = {
  deals: string[];
  width: number;
  sent: Sent[];
  must: Record<string, string[]>;
  extra: (dealId: string) => Promise<DocRecord[]>;
};

export async function followUpEvidence({ deals, width, sent, must, extra }: ReadFollowUp) {
  const half = Math.ceil(width / 2);
  const room = Math.max(1, Math.ceil(half / deals.length));
  const selected = new Set(sent.map(({ rec }) => rec.docId));
  const pools: DealDoc[][] = [];
  for (const dealId of deals) {
    const found = (await extra(dealId)).filter(({ docId }) => !selected.has(docId));
    pools.push(found.slice(0, room).map((rec) => ({ dealId, rec })));
  }
  const required = new Map(deals.map((dealId) => [dealId, new Set(must[dealId] ?? [])]));
  const keep = (doc: Sent) => required.get(doc.dealId)?.has(doc.rec.docId);
  const kept = sent.filter(keep);
  const optional = sent.filter((doc) => !keep(doc));
  const added = interleave(pools).slice(0, Math.max(0, Math.min(half, width - kept.length)));
  const rest = optional.slice(0, Math.max(0, width - kept.length - added.length));
  return { added, kept: [...kept, ...rest] };
}

export function memoSummaryReadFailure(error: Failure) {
  return error.kind === 'unreachable' ? failure(resultError(error), `${SERVICE} did not answer`) : fail(error);
}

export function readWidths({ width, batch }: { width?: number; batch?: number }) {
  const limits = control.limits;
  return { width: width ?? limits.docsPerCall, batch: Math.max(1, batch ?? limits.itemsPerCall) };
}
