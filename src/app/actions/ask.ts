/**
 * Ask a question of a deal, or across the person's own deals, and hand back the answer with its sources (#1625). The
 * conversation fields are what a chat sends along so that a follow-up carries on; a caller with one question leaves
 * them out.
 */
import { settled } from '../settled';
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { ok } from '../../domain/result';
import { ownFilesId } from '../../domain/model';
import { myDeals, type State } from '../state';

/** The thread the model service keeps for a chat, as the last answer left it. */
const threadSchema = z.object({
  id: z.string().describe('The conversation’s id in the model service'),
  model: z.string().describe('The model the conversation was held with'),
  tokens: z.number().describe('How many tokens the conversation holds'),
  opened: z.array(z.object({
    dealId: z.string().describe('The deal the document is in'),
    docId: z.string().describe('The document'),
  })).describe('The documents it has opened'),
  questions: z.array(z.string()).optional().describe('The questions it has shown the model, by id'),
  transcript: z.string().optional().describe('The file that holds the conversation as it was last compacted'),
  call: z.string().optional().describe('The tool call the last answer was given by'),
});

/** Asked across deals, only the person's own deals are searched, and the files they attached on Home are read. */
function acrossDeals(state: State) {
  return {
    dealIds: myDeals(state).map((deal) => deal.id),
    ...(state.user ? { files: ownFilesId(state.user.name) } : {}),
  };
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
    thread: threadSchema.optional().describe('The model service’s conversation, as the last answer left it'),
  }),
  async run(store, input) {
    const missing = input.dealId ? dealMissing(store, input.dealId) : undefined;
    if (missing) return missing;
    const state = store.get();
    const { dealId, history, model, ...rest } = input;
    const where = dealId ? { dealId } : acrossDeals(state);
    // before the models have loaded (just after a sign-in): the person's own default, else the standard tier
    const tier = model ?? (state.model || state.prefs.model || 'standard');
    const request = { ...where, ...rest, history: history ?? [], model: tier };
    const answered = await settled(async () => ok(await store.services.ai.answer(request)));
    if (!answered.ok) return answered;
    store.touchCached();   // answering may have loaded documents into the store
    return answered.value;
  },
});
