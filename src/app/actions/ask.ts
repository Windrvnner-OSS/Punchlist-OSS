/** Private model call used by the saved conversation worker (#1739). */
import { settled } from '../settled';
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { ok } from '../../domain/result';
import { ownFilesId } from '../../domain/model';
import { chatSummarySchema } from '../../ports/chatSummary';
import { modelThreadSchema } from '../../ports/modelThread';
import { myDeals, type State } from '../state';

/** Asked across deals, only the person's own deals are searched, and the files they attached on Home are read. */
function acrossDeals(state: State) {
  return {
    dealIds: myDeals(state).map((deal) => deal.id),
    ...(state.user ? { files: ownFilesId(state.user.name) } : {}),
  };
}

// Before models load, use the person's default or the standard tier.
export function modelTier(state: State, model?: string): string {
  return model ?? (state.model || state.prefs.model || 'standard');
}

export const Ask = defineAction({
  name: 'Ask',
  description: 'Ask a question of a deal, or across your deals, and get the answer with its sources',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).optional().describe('The deal to ask about; left out, your own deals are asked'),
    message: z.string().min(1).describe('The question'),
    history: z.array(z.object({
      role: z.enum(['me', 'ai']).describe('Who said it: you or the model'),
      text: z.string().describe('What was said'),
      id: z.string().optional().describe('The message’s id, which a kept summary names'),
    }))
      .optional().describe('The earlier turns of the conversation, in order'),
    model: z.string().optional().describe('The model tier to answer with; left out, your own default'),
    findingId: z.string().optional().describe('The finding the question is about'),
    questionId: z.string().optional().describe('The Q&A question the question is about'),
    attachments: z.array(z.object({
      doc: z.string().describe('The document’s name'),
      docId: z.string().describe('The document'),
    }))
      .optional().describe('The documents attached to the question'),
    runId: z.string().optional().describe('A name for this answer while it is being worked on'),
    conversation: z.string().optional().describe('The conversation the question is part of'),
    summary: chatSummarySchema
      .optional()
      .describe('The summary the last answer kept of a long chat’s older messages'),
    asked: z.string().optional().describe('The id of the message being answered'),
    thread: modelThreadSchema.optional().describe('The model service’s conversation, as the last answer left it'),
  }),
  async run(store, input) {
    const missing = input.dealId ? dealMissing(store, input.dealId) : undefined;
    if (missing) return missing;
    const state = store.get();
    const { dealId, history, model, ...rest } = input;
    const where = dealId ? { dealId } : acrossDeals(state);
    const tier = modelTier(state, model);
    const request = { ...where, ...rest, history: history ?? [], model: tier };
    const answered = await settled(async () => ok(await store.services.ai.answer(request)));
    if (!answered.ok) return answered;
    store.touchCached();   // answering may have loaded documents into the store
    return answered.value;
  },
});
