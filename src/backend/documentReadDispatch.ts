import { fail, ok, type Result } from '../domain/result';
import type { AgentKit, Ask, Sent, Unusable, WorkbookProjection } from './agentKit';
import { addReadSources, type EarlierRead } from './documentReadRounds';
import { requireDispatchedEvidence, requirePreparedEvidence } from './evidenceAvailability';
import { KEY_INFORMATION, readReplyCheck } from './keyInformation';
import type { LookupMemoryRun } from './keyInformationMemoryRun';
import { withFewerChanges } from './limits';
import type { createListedSend } from './listedSend';
import type { ListedDispatch } from './rangeDispatch';
import { presentDocs } from './workbookDispatch';
import { preparedHandles, sourceKey, unopenedSources, type Preparation, type PreparedSource } from './presentSources';
import {
  previousRangeListing, rangeRevision, rangesPrompt, workbookReply, withoutRangeRequests, type RangeReply,
} from './rangeRequests';
import type { ReadAgain } from './reassessReads';
import { docHandle, docsUnusable } from './recordIds';

type Listing = ListedDispatch & { comparisonNotices: string[] };
type ReadDispatch = Pick<AgentKit, 'where' | 'records'> & {
  sendForDeals: ReturnType<typeof createListedSend<Listing>>;
  searchWorkbookProjection?: WorkbookProjection;
  rangeProjection?: WorkbookProjection;
  askRead: (
    asking: ReadAsking, source: Pick<Ask, 'files' | 'preparation'>, prompt: string, unusable: Unusable,
    sent: Sent[], contract: RangeReply,
  ) => Promise<Record<string, unknown> | null>;
};

export function documentRanges(kind: string, deals: string[], prepare: AgentKit['prepareWorkbook']) {
  // Search requests workbook ranges through the agent read tool.
  if (!prepare || kind === 'search') return undefined;
  return { prepare, spansDeals: deals.length > 1 };
}

/** What an answer's read asks with, and the model it is on. */
export type ReadAsking = {
  kind: string; ask: string; shape: string; keys: string[]; deals: string[];
  again?: ReadAgain; shared?: string;
  shown?: string[]; using: string; canRetry: boolean; why: NonNullable<Ask['why']>; comparisonNotices?: string[];
  required?: ReadonlySet<string>; ranges?: boolean; memory?: LookupMemoryRun;
};
/**
 * One round of an answer's read: `sent` is sent and the question asked. A request refused as too long lists fewer
 * tracked changes, while it lists any, before `read` leaves a document out (#1381). What cannot be opened on this PC
 * is taken out of `sent`, since it was not read and cannot be cited.
 */
export async function readRound(
  kit: ReadDispatch, sent: Sent[], round: number, asking: ReadAsking, prior?: EarlierRead,
): Promise<Result<Record<string, unknown> | null>> {
  const { sendForDeals, where, askRead, searchWorkbookProjection, rangeProjection } = kit;
  const earlier = [...(asking.again?.earlier ?? []), ...(prior?.sent ?? [])];
  const gone = earlier.map(({ dealId, rec }) => ({ dealId, docId: rec.docId }));
  const project = asking.kind === 'search' ? searchWorkbookProjection : rangeProjection;
  return withFewerChanges(async (share) => {
    const spansDeals = asking.deals.length > 1;
    const { files, preparation, listing, got, listedHandles, comparisonNotices } = await sendForDeals(
      sent, spansDeals, share, asking.using, asking.deals, asking.kind === 'search', project,
    );
    asking.comparisonNotices?.push(...comparisonNotices);
    if (asking.required) {
      requireDispatchedEvidence(asking.required, sent, got, preparation);
      requirePreparedEvidence(preparation, asking.required);
    }
    const notesOnly = !sent.length && !!prior?.notes?.length;
    if (!got.length && !notesOnly) return unopenedRound(asking.kind, sent, preparation, comparisonNotices);
    sent.splice(0, sent.length, ...got);
    const contract = workbookReply(asking, [...sent, ...(prior?.sent ?? [])], asking.ranges);
    const unusable = (text: string) => {
      const present = presentDocs(sent, preparation);
      const handles = preparedHandles(listedHandles, preparation, (doc) => docHandle(doc, spansDeals));
      const standard = docsUnusable(present, spansDeals, contract.keys, where, asking.shown, gone, handles);
      const check = readReplyCheck(asking.kind,
        (reply) => standard(contract.ranges ? withoutRangeRequests(reply, contract.keys) : reply), contract.ranges);
      return check(text);
    };
    const prompt = readPrompt(kit.records, listing, sent, round, asking, contract, prior);
    const citedSources = [...earlier];
    addReadSources(citedSources, sent);
    const reply = await askRead(asking, { files, preparation }, prompt, unusable, citedSources, contract);
    return got.length ? acceptedRead(asking, sent, preparation, reply) : ok(reply);
  });
}
function unopenedRound(kind: string, sent: Sent[], preparation: Preparation, notices: string[]) {
  const keyOf = ({ dealId, rec }: Pick<PreparedSource, 'dealId' | 'rec'>) => sourceKey(dealId, rec.docId);
  const visible = new Set(preparation.sources.map(keyOf));
  const unread = kind === 'search' ? sent.filter((doc) => visible.has(keyOf(doc))) : sent;
  const error = unopenedSources(unread, preparation.missing.size ? preparation.missing.values() : undefined);
  return fail(notices.length ? { ...error, message: notices.join('\n') } : error);
}

/** A reassessment cannot keep a revision made without some of its chosen evidence (#417). */
function acceptedRead(
  asking: ReadAsking, sent: Sent[], preparation: Preparation, reply: Record<string, unknown> | null,
) {
  const { missing } = preparation;
  const omitted = ({ dealId, rec }: Sent) => missing.has(sourceKey(dealId, rec.docId));
  const unread = sent.filter(omitted);
  if (asking.required && unread.some(({ rec }) => asking.required?.has(rec.docId))) {
    return fail(unopenedSources(unread, missing.values()));
  }
  if (unread.length) sent.splice(0, sent.length, ...sent.filter((doc) => !omitted(doc)));
  if (!sent.length) {
    return fail(unopenedSources(unread, missing.values()));
  }
  asking.comparisonNotices?.push(...missing.values());
  return ok(reply);
}

/** the prompt of an answer's read: in the first round the model may say what else it needs */
function readPrompt(
  records: AgentKit['records'],
  listing: string, sent: Sent[], round: number, asking: ReadAsking, contract: RangeReply, prior?: EarlierRead,
): string {
  const inAll = asking.deals.reduce((sum, d) => sum + records(d).length, 0);
  const room = asking.deals.length > 1 ? 'these data rooms' : 'the data room';
  const need = round === 1 && asking.kind !== KEY_INFORMATION
    ? ' If a document you were not given is needed to answer, add "need": ["a few words describing it"].'
    : '';
  const workbooks = prior?.sent ?? [];
  const ranges = contract.ranges ? rangesPrompt([...sent, ...workbooks]) : '';
  const previousRanges = contract.ranges ? previousRangeListing(sent, workbooks, asking.deals.length > 1) : '';
  const carried = prior ? rangeRevision(prior.reply, prior.notes) : '';
  return `Documents:\n${listing}${previousRanges}\n\nThese are ${sent.length} of the ${inAll} documents in ${room}: `
    + 'the ones chosen as likeliest to bear on this. You have not seen the others, so do not say '
    + 'what the data room as a whole does or does not contain; say what these documents show.'
    + `\n\n${asking.ask}${carried}`
    + `\n\nReply as JSON: ${contract.shape}${need}${ranges}`;
}
