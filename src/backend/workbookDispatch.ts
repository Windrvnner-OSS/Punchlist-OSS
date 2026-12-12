import { codeOf, type AgentKit, type Ask, type Sent, type WorkbookProjection } from './agentKit';
import { requireDispatchedEvidence, requirePreparedEvidence } from './evidenceAvailability';
import { DESCRIPTION_SHAPE } from './fencedPrompts';
import { withFewerChanges, type ChangeShare } from './limits';
import { preparedPresent, sourceKey, SOURCE_GONE, type Preparation } from './presentSources';
import { rangeDispatchPrompt, readRangeDispatch, type ListedDispatch } from './rangeDispatch';
import { workbookReply } from './rangeRequests';
import type { ReportKit } from './reportTypes';
import { VERIFY_SHAPE } from './verifyFindingPrompt';

export type WorkbookDispatch = {
  prepare: AgentKit['prepareWorkbook'];
  jsonOnly: string;
  send: (docs: Sent[], share: ChangeShare, model: string, project?: WorkbookProjection) => Promise<ListedDispatch>;
  askJson: (input: Ask & { split?: boolean }, keys: string[], shape?: string) =>
    Promise<Record<string, unknown> | null>;
};

export function presentDocs(got: Sent[], preparation: Preparation) {
  return got.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
}

/** what a description holds, as the model is asked for it */
export const describeFields = () =>
  '"summary": two or three sentences: what it is, the parties, its date, what it covers.\n'
  + '"keywords": the terms someone would search for to find it. Include the other '
  + 'words people use for the same things (for a permit: consent, license, licence, approval), since it is found by '
  + 'these words. Include defined abbreviations and their expanded forms from the document.\n'
  + '"version" and "date": the version and date written inside the document, each as an object with numeric '
  + '"page" and exact "quote", or null if absent. Use the document itself and leave the words as written.';

export function reportSender(
  kit: WorkbookDispatch, dealId: string, models: { fast: string; standard: string },
  withContext: (target: Sent) => Sent[],
): ReportKit['send'] {
  return async (rec, share, tier, page) => {
    const model = models[tier];
    // #2248: Standard extraction must read outline rows again in their grid blocks.
    const project = tier === 'fast' ? undefined : kit.prepare;
    const { files, preparation, listing, got, listedHandles } =
      await kit.send(withContext(page ?? { dealId, rec }), share, model, project);
    if (!got.some((doc) => doc.rec.docId === rec.docId)) return null;
    preparation.required = new Set([sourceKey(dealId, rec.docId)]);
    return { files, preparation, listing, sent: got, listedHandles };
  };
}

export async function reviewWorkbook(
  kit: WorkbookDispatch, doc: Sent, model: string, current: () => boolean, response: Pick<Ask, 'why' | 'unusable'>,
) {
  return withFewerChanges(async (share) => {
    const send = (docs: Sent[]) => kit.send(docs, share, model);
    const answer = await readRangeDispatch(await send([doc]), {
      prepare: kit.prepare, send,
      ask: async ({ files, preparation, listing, got }, prior) => {
        if (!got.length || !current()) return { sent: got, reply: null };
        const contract = workbookReply({
          keys: ['summary', 'keywords', 'ranges'], shape: `{${DESCRIPTION_SHAPE}}`,
        }, got, true);
        const body = `Documents:\n${listing}\n\nDescribe the document ${doc.rec.name}.\n${describeFields()}\n`
          + `Reply as JSON: ${contract.shape}`;
        const prompt = rangeDispatchPrompt(body, got, contract, prior);
        const input = { kind: 'describe', model, system: kit.jsonOnly, files, preparation, prompt, ...response };
        const reply = await kit.askJson(input, contract.keys, contract.shape);
        if (codeOf(response.why?.error) === SOURCE_GONE) throw response.why?.error;
        return { sent: presentDocs(got, preparation), reply };
      },
    });
    return answer.reply;
  });
}

/**
 * A re-check's reply on `sent`, listing fewer tracked changes while a refusal as too long can be met that way
 * (#1381). Undefined when a folder stopped answering since they were chosen: it is not judged on the rest.
 */
export async function verifyAsk(
  kit: WorkbookDispatch, sent: Sent[], required: Set<string>, model: string,
  ask: (shape: string) => string, advisorRule: string, why?: Ask['why'],
) {
  return withFewerChanges(async (share) => {
    const send = (docs: Sent[]) => kit.send(docs, share, model);
    const answer = await readRangeDispatch(await send(sent), {
      send, prepare: kit.prepare,
      ask: async ({ files, preparation, listing, got }, prior) => {
        requireDispatchedEvidence(required, sent, got, preparation);
        if (!got.length) return { sent: got, reply: null };
        requirePreparedEvidence(preparation, required);
        const contract = workbookReply({ shape: VERIFY_SHAPE, keys: ['stands', 'ranges'] }, got, !!kit.prepare);
        const body = `Documents:\n${listing}\n\n${ask(contract.shape)}`;
        const prompt = rangeDispatchPrompt(body, got, contract, prior);
        const reply = await kit.askJson({
          kind: 'verify', model, system: `${kit.jsonOnly}\n${advisorRule}`, files, preparation, prompt, why,
        }, contract.keys, contract.shape);
        if (codeOf(why?.error) === SOURCE_GONE) throw why?.error;
        return { sent: presentDocs(got, preparation), reply };
      },
    });
    return answer.reply;
  });
}
