import { chained } from '../domain/errors';
import type { AgentKit, Sent } from './agentKit';
import { workbookRemainders } from './modelWorkbook';
import { docHandle } from './recordIds';
import {
  readRequestedRanges, keepRangeAnswer, parseRangeRequests, rangeRefusal, withRangeCoverage,
} from './rangeRequests';
import { sameDoc } from './agentBatches';

type Reply = Record<string, unknown>;
export type RangeTurn = { sent: Sent[]; reply: Reply | null };
export type RangeRevision = { page?: Sent; earlier: Reply; notes: string[]; sent: Sent[] };

type RangeRounds = {
  prepare?: AgentKit['prepareWorkbook'];
  mustReadEveryRange?: boolean;
  revise: (next: RangeRevision) => Promise<RangeTurn>;
  keep?: (reply: Reply, earlier: Reply) => Reply;
};

// #2248: Exhaustive reads use the grid block as evidence. First rows in the outline are context.
function workbookGridEvidence(doc: Sent): Sent {
  const page = doc.workbook;
  if (page?.partial) return { ...doc, workbook: { ...page, shown: page.range ? [page.range] : [] } };
  return doc;
}

function nextExhaustiveRange(sent: Sent[]): Reply {
  for (const doc of sent) {
    const next = doc.workbook?.remaining[0];
    if (next) return { ranges: [{ docs: [docHandle(doc, false)], ...next }] };
  }
  return {};
}

// #2248: A refused selection stays unshown. Return the exact refusal with the last successful attachments.
async function reviseRange(input: RangeRounds, prior: RangeRevision) {
  try {
    return await input.revise(prior);
  } catch (error) {
    const refused = rangeRefusal(prior.page, error);
    if (!refused || input.mustReadEveryRange) throw error;
    return input.revise({ ...prior, page: undefined, notes: [...prior.notes, refused] });
  }
}

// #2248: A repeated request can stop the loop even though its grid was never sent.
function assertComplete(sent: Sent[], notes: string[] = []) {
  const unread = sent.flatMap((doc) => doc.workbook ? workbookRemainders(doc.rec.name, doc.workbook) : []);
  if (unread.length || notes.length) throw new Error(`Unread workbook ranges:\n${[...unread, ...notes].join('\n')}`);
}

/** #2248: Advance using the same range requests for model-selected and exhaustive workbook reads. */
export async function workbookRangeRounds(initial: RangeTurn, input: RangeRounds): Promise<RangeTurn> {
  const { prepare, mustReadEveryRange, keep = keepRangeAnswer } = input;
  if (!initial.reply) return initial;
  const handled = new Set<string>();
  const pending: Sent[] = [];
  let sent = initial.sent;
  let reply = initial.reply;
  let earlier = reply;
  while (prepare) {
    const resolve = (handle: string) => sent.find((doc) => docHandle(doc, false) === handle);
    const requested = mustReadEveryRange ? nextExhaustiveRange(sent) : reply;
    const { added, notes } = await readRequestedRanges(
      parseRangeRequests(requested), resolve, prepare, sent, handled, mustReadEveryRange,
    );
    if (mustReadEveryRange && notes.length) assertComplete(sent, notes);
    pending.unshift(...added);
    const page = pending.shift();
    if (!page && !notes.length) break;
    const next = await reviseRange(input, { page, earlier, notes, sent });
    if (!next.reply) return { sent, reply: null };
    sent = mustReadEveryRange ? next.sent.map((doc) => withRangeCoverage(doc, sent)) : next.sent;
    reply = next.reply;
    earlier = keep(reply, earlier);
  }
  // Without a workbook reader nothing can be paged, so nothing is left unread.
  if (mustReadEveryRange && prepare) assertComplete(sent);
  return { sent, reply: earlier };
}

export function replaceRangePage(sent: Sent[], page?: Sent): Sent[] {
  return page ? sent.map((doc) => sameDoc(doc, page) ? page : doc) : sent;
}

type GridDispatch = { sent: Sent[] };

/** #2248: Extraction reads each grid block once and uses only that block's citation coverage. */
export async function readEveryWorkbookRange<Dispatch extends GridDispatch>(
  initial: Dispatch, prepare: AgentKit['prepareWorkbook'], send: (page: Sent) => Promise<Dispatch | null | undefined>,
  ask: (dispatch: Dispatch) => Promise<Reply | null>,
) {
  const readPage = async (dispatch: Dispatch) => {
    const sent = dispatch.sent.map(workbookGridEvidence);
    const outlineOnly = sent.some(({ workbook }) => workbook?.partial && !workbook.range);
    try {
      return { sent, reply: outlineOnly ? {} : await ask({ ...dispatch, sent }) };
    } catch (error) {
      const range = sent[0]?.workbook?.range;
      if (!range) throw error;
      throw chained(`${sent[0].rec.name} ${JSON.stringify(range)}`, error);
    }
  };
  return workbookRangeRounds(await readPage(initial), {
    prepare,
    mustReadEveryRange: true,
    revise: async ({ page }) => {
      if (!page) throw new Error('No workbook range to send');
      const next = await send(page);
      if (!next) throw new Error(`Could not send ${page.rec.name} ${JSON.stringify(page.workbook?.range)}`);
      return readPage(next);
    },
  });
}
