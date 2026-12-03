/**
 * Reassessment reads evidence in batches and carries each revision and its confirmed sources into the next call.
 * Blacklines stay with their clean drafts when first batched and when a refused call is split.
 */
import { MODEL_TEXT_MAX, overTarget } from '../domain/importExport';
import type { Source } from '../domain/model';
import { fail, ok, type Result } from '../domain/result';
import { batchesOf, splitBatch } from './agentBatches';
import type { Cited, DealDoc, Sent } from './agentKit';
import type { DocRecord } from './documents';
import { reassessPrompt } from './fencedPrompts';
import { PARAGRAPH_SEAM, prose, strings } from './lenient';
import { isTooLong, UNREAD_REPLY } from './limits';

export type ReadAgain = {
  escalate: string;
  usable: (reply: Record<string, unknown>) => boolean | Promise<boolean>;
  /** what is wrong with a reply, as the send-back says it: fixed, or told from the reply (#1665) */
  wrong: string | ((reply: Record<string, unknown>) => string | Promise<string>);
  shown?: string[];
  cited?: (reply: Record<string, unknown>) => string[];
  complete?: (original: Record<string, unknown>, corrected: Record<string, unknown>) => boolean | Promise<boolean>;
  earlier?: Sent[];
};

type Revision = { text: string; sources: Source[] };
type ReadReply = Record<string, unknown>;

type Reassessment = {
  page: DealDoc[];
  title: string;
  original: string;
  responses: string;
  escalate: string;
  shown: string[];
};

type ReassessmentReads = {
  clean: Map<string, DocRecord>;
  width: number;
  read: (prompt: string, shape: string, again: ReadAgain, batch: DealDoc[]) =>
    Promise<Result<{ reply: ReadReply; sent: Sent[] }>>;
  fitConfirmed: (text: string, cited: Cited[], sent: Sent[]) => Promise<Revision>;
};

/** A listed pair occupies one unit at the position of its first listed document. */
function reassessmentBatches(docs: DealDoc[], clean: Map<string, DocRecord>, batchWidth: number) {
  const blacklineFor = new Map<string, DealDoc>();
  for (const doc of docs) {
    const companion = clean.get(doc.rec.docId);
    if (companion && !blacklineFor.has(companion.docId)) blacklineFor.set(companion.docId, doc);
  }
  const units = new Set(docs.map((doc) => blacklineFor.get(doc.rec.docId) ?? doc));
  return batchesOf([...units], () => clean, batchWidth);
}

/** Retry a refused reassessment on its leading half, keeping a blackline with its clean draft. */
function halveReassessment(sent: Sent[], clean: Map<string, DocRecord>): boolean {
  const [batch] = reassessmentBatches(sent, clean, Infinity);
  const [half] = splitBatch(batch);
  if (!half || half.recs.length >= sent.length) return false;
  sent.splice(0, sent.length, ...half.recs);
  return true;
}

/** A refused reassessment retries on less evidence in the same round. */
export async function readReassessmentRound(
  sent: Sent[],
  read: () => Promise<Result<ReadReply | null>>,
  cleanDraftsOf: (dealId: string) => Map<string, DocRecord>,
  failure: (error: unknown, message: string) => Result<never>,
): Promise<Result<ReadReply | null>> {
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!isTooLong(error)) throw error;
      if (!halveReassessment(sent, cleanDraftsOf(sent[0].dealId))) {
        return failure(error, 'The documents could not be read');
      }
    }
  }
}

const reassessedParas = (reply: Record<string, unknown>) => prose(reply.body)
  .flatMap((p) => p.split(/\n\s*\n/)).filter((p) => p.trim());

/** A citation correction keeps every paragraph of the readable reassessment. */
function completeReassessment(original: ReadReply, corrected: ReadReply): boolean {
  /** Count distinct written paragraphs while preserving their original text in the reassessment. */
  const count = (reply: ReadReply) => new Set(strings(reassessedParas(reply))).size;
  return count(corrected) >= count(original);
}

function reassessmentSources(sources: Source[]): string {
  if (!sources.length) return '';
  const listed = sources.map((source, index) => {
    const quote = source.quote ? ` — ${source.quote}` : '';
    return `[${index + 1}] ${source.docId}: ${source.doc}, ${source.loc}${quote}`;
  });
  return listed.join('\n');
}

/** Each explicit page revises the preceding reply. Only attachments actually sent may support it. */
export async function readReassessment(
  input: Reassessment, dependencies: ReassessmentReads,
): Promise<Result<{ text: string; sources: Source[]; sent: Sent[] }>> {
  const { page, title, original, responses, escalate, shown } = input;
  const { clean, width, read, fitConfirmed } = dependencies;
  // A reply naming a question id it was not shown is asked again (#1105).
  const again = {
    escalate, shown, cited: reassessedParas, complete: completeReassessment,
    usable: (reply: Record<string, unknown>) => {
      const paragraphs = reassessedParas(reply);
      return paragraphs.length > 0 && !overTarget(paragraphs);
    },
    wrong: `"body" has no paragraphs in it, or is over ${MODEL_TEXT_MAX.toLocaleString('en-US')} characters`,
  };
  const shape = '{"body": ["one paragraph per string, with [n] or [absent]"], "sources": [...]}';
  const queue = reassessmentBatches(page, clean, width).map((batch) => batch.recs);
  const earlier = new Map<string, Sent>();
  let carried: { text: string; sources: Source[] } = { text: original, sources: [] };
  for (let batch = queue.shift(); batch; batch = queue.shift()) {
    const body = carried.text.split(PARAGRAPH_SEAM).join('\n\n');
    const prompt = reassessPrompt(title, [body], responses, reassessmentSources(carried.sources));
    const r = await read(prompt, shape, { ...again, earlier: [...earlier.values()] }, batch);
    if (!r.ok) return r;
    const { reply, sent } = r.value;
    if (!again.usable(reply)) return fail({ kind: 'failed', message: UNREAD_REPLY });
    const sentIds = new Set(sent.map(({ rec }) => rec.docId));
    const remaining = batch.filter(({ rec }) => !sentIds.has(rec.docId));
    if (remaining.length === batch.length) {
      return fail({ kind: 'failed', message: 'The documents for this could not be opened on this PC' });
    }
    if (remaining.length) queue.unshift(remaining);
    sent.forEach((attachment) => {
      earlier.set(attachment.rec.docId, attachment);
    });
    const text = reassessedParas(reply).join(PARAGRAPH_SEAM);
    carried = await fitConfirmed(text, reply.sources as Cited[], [...earlier.values()]);
  }
  return ok({ ...carried, sent: [...earlier.values()] });
}
