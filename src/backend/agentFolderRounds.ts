import { codeOf, type AgentKit, type Cited, type Sent } from './agentKit';
import { BATCH_SHAPE } from './agentPrompts';
import type { AgentRun } from './agentRun';
import { readUnits, renderUnits } from './citationUnits';
import { addReadSources } from './documentReadRounds';
import { PARAGRAPH_SEAM } from './lenient';
import { preparedHandles, preparedPresent, SOURCE_GONE } from './presentSources';
import { checkPassageCitations, completePassages } from './quoteCheck';
import {
  isRangeReply, keepRangeAnswer, parseRangeRequests, previousRangeListing, rangeRefusal, rangeRevision, rangesPrompt,
  readRequestedRanges, workbookReply, withoutRangeRequests, withRangeCoverage,
} from './rangeRequests';
import { docsUnusable, promptIdsIn } from './recordIds';
import { chained } from '../domain/errors';
import { errorText } from '../domain/result';
import { isTooLong } from './limits';

const BATCH_KEYS = ['text', 'sources', 'ranges'];
type Dispatch = Awaited<ReturnType<AgentKit['send']>>;
type Reply = Record<string, unknown>;
type FolderRounds = {
  run: AgentRun;
  model: string;
  body: (shape: string) => string;
  send: (docs: Sent[]) => Promise<Dispatch>;
  reportFailure: (reason: string) => void;
};
type PriorBatch = { got: Sent[]; reply: Reply; notes: string[] };

function presentIn({ preparation }: Dispatch, docs: Sent[]) {
  return docs.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
}

async function askFolderRound(input: FolderRounds, dispatch: Dispatch, prior?: PriorBatch) {
  const { run, model } = input;
  const { kit, spansDeals } = run;
  const { files, preparation, listing, got, listedHandles = [] } = dispatch;
  const earlier = prior?.got ?? [];
  const sources = () => {
    const result = [...earlier];
    addReadSources(result, presentIn(dispatch, got));
    return result;
  };
  const contract = workbookReply({ shape: BATCH_SHAPE, keys: BATCH_KEYS }, sources(), !!kit.prepareWorkbook);
  const body = input.body(contract.shape);
  const remaining = contract.ranges ? previousRangeListing(got, earlier, spansDeals) : '';
  const carried = prior ? rangeRevision(prior.reply, prior.notes) : '';
  const prompt = `Documents:\n${listing}${remaining}\n\n${body}${carried}`
    + (contract.ranges ? rangesPrompt(sources()) : '');
  const shown = promptIdsIn(body);
  const listed = [...run.handlesInListing(listing), ...listedHandles];
  const unusable = (text: string) => {
    const handles = preparedHandles(listed, preparation, (doc) => run.idOf(doc));
    const check = docsUnusable(sources(), spansDeals, contract.keys, kit.where, shown, [], handles);
    return check(contract.ranges ? withoutRangeRequests(text, contract.keys) : text);
  };
  const why: { error?: Error } = {};
  const ask = { kind: 'folder', model, system: kit.rules, files, preparation, prompt, unusable, why };
  const fitted = (reply: Reply) => {
    const text = renderUnits(readUnits(reply.text).units, PARAGRAPH_SEAM);
    return kit.fit(text, reply.sources as Cited[], sources(), { withDeal: true });
  };
  const citations = async (reply: Reply) => isRangeReply(reply, contract.ranges)
    ? { problem: null, usable: true } : checkPassageCitations(reply, await fitted(reply));
  const reply = await kit.askJson(ask, contract.keys, contract.shape, citations, completePassages(fitted));
  const sourceGone = codeOf(why.error) === SOURCE_GONE;
  const reason = why.error && (sourceGone || prior) ? errorText(why.error) : undefined;
  return { got: sources(), reply, why: reason, sourceGone };
}

/** #2248: Every requested page has a separate attachment and advances the batch's citation coverage. */
export async function readFolderRounds(input: FolderRounds, initial: Dispatch) {
  const { run } = input;
  const prepare = run.kit.prepareWorkbook;
  let answer = await askFolderRound(input, initial);
  if (!prepare || !answer.reply) return answer;
  const handled = new Set<string>();
  const pending: Sent[] = [];
  let reply = answer.reply;
  let kept = reply;
  for (;;) {
    const resolve = (handle: string) => answer.got.find((doc) => run.idOf(doc) === handle);
    const { added, notes } = await readRequestedRanges(
      parseRangeRequests(reply), resolve, prepare, answer.got, handled,
    );
    pending.unshift(...added);
    const next = pending.shift();
    if (!next && !notes.length) return answer;
    const prior = { got: answer.got, reply: kept, notes };
    const revision = await reviseFolderRound(input, prior, next);
    if (!revision.reply) {
      if (revision.sourceGone) return revision;
      const failures = [...prior.notes, ...(revision.why ? [revision.why] : [])];
      if (failures.length) input.reportFailure(failures.join('\n'));
      return { ...answer, got: revision.got };
    }
    reply = revision.reply;
    kept = keepRangeAnswer(reply, kept);
    answer = { ...revision, reply: kept };
  }
}

async function reviseFolderRound(input: FolderRounds, prior: PriorBatch, next?: Sent) {
  const docs = next ? [withRangeCoverage(next, prior.got)] : [];
  try {
    const dispatch = await input.send(docs);
    prior.notes.push(...(dispatch.preparation?.missing.values() ?? []));
    return await askFolderRound(input, dispatch, prior);
  } catch (error) {
    const refused = rangeRefusal(next, error);
    if (!refused) throw error;
    prior.notes.push(refused);
    return askRangeError(input, prior);
  }
}

async function askRangeError(input: FolderRounds, prior: PriorBatch) {
  try {
    return await askFolderRound(input, await input.send([]), prior);
  } catch (error) {
    if (!isTooLong(error)) throw chained(prior.notes.join('\n'), error);
    return { got: prior.got, reply: null, why: errorText(error), sourceGone: false };
  }
}
