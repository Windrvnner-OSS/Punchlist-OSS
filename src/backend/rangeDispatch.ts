import type { Sent } from './agentKit';
import type { Preparation } from './presentSources';
import { rangeRevision, rangesPrompt, workbookReply, withRangeCoverage } from './rangeRequests';
import { replaceRangePage, workbookRangeRounds, type RangeRevision, type RangeTurn } from './workbookRangeRounds';

export type ListedDispatch = {
  got: Sent[]; files: string[]; listing: string; preparation: Preparation; listedHandles: string[];
};

export function rangeDispatchPrompt(
  body: string, sent: Sent[], contract: ReturnType<typeof workbookReply>, prior?: RangeRevision,
) {
  return body + (prior ? rangeRevision(prior.earlier, prior.notes) : '') + (contract.ranges ? rangesPrompt(sent) : '');
}

type RevisionInput = {
  prepare?: Parameters<typeof workbookRangeRounds>[1]['prepare'];
  send: (docs: Sent[]) => Promise<ListedDispatch>;
  ask: (dispatch: ListedDispatch, prior?: RangeRevision) => Promise<RangeTurn>;
  keep?: Parameters<typeof workbookRangeRounds>[1]['keep'];
};

/** #2248: Resend the listed files, replacing the requested workbook with its new attachment. */
export async function readRangeDispatch(initial: ListedDispatch, input: RevisionInput) {
  return workbookRangeRounds(await input.ask(initial), {
    prepare: input.prepare,
    keep: input.keep,
    revise: async (prior) => {
      const page = prior.page && withRangeCoverage(prior.page, prior.sent);
      const dispatch = await input.send(replaceRangePage(prior.sent, page));
      prior.notes.push(...dispatch.preparation.missing.values());
      return input.ask(dispatch, prior);
    },
  });
}

