/**
 * A conversation on the ChatGPT account service (#1739). The service keeps nothing between calls, so the conversation
 * is kept here and every turn sends all of it again, like the chat-completions route does for a server that keeps none
 * (src/backend/openai.ts). After a restart it is gone, and the app carries on in a new conversation with the
 * transcript attached. Native tool calls are not taken: the service refuses them as a bad request, which makes the app
 * call tools in the reply text instead (src/backend/ai.ts). A reply schema (`schema`) is not sent: whether the service
 * takes one is unknown until a captured request shows it (native reply format plan, task 4a).
 */
import { SERVICE } from '../control';
import type { ConverseInput, Conversed, ReportUse, TokenUse } from './service';

type Item = Record<string, unknown>;
type Answer = { text: string; tokens?: number; usage?: TokenUse };

export function planConversations(deps: {
  ask: (payload: Record<string, unknown>, reportFailed?: ReportUse) => Promise<Answer>;
  parts: (files: string[] | undefined, prompt: string) => unknown[];
  model: (tier: string) => string;
}) {
  const talks = new Map<string, { items: Item[]; instructions?: string }>();
  let count = 0;
  async function converse(input: ConverseInput, report?: ReportUse): Promise<Conversed> {
    if (input.tools) {
      const message = `${SERVICE} does not take tool calls on this service`;
      throw Object.assign(new Error(message), { status: 400, param: 'tools' });
    }
    let id = input.conversation;
    const kept = id ? talks.get(id) : undefined;
    if (id && !kept) throw Object.assign(new Error(`${SERVICE} no longer has this conversation`), { code: 'gone' });
    if (!id) id = `plan_talk_${++count}_${Date.now().toString(36)}`;
    const said: Item[] = [...(kept?.items ?? []), { role: 'user', content: deps.parts(input.files, input.prompt) }];
    // the app sends its instructions on the first turn only, so they are kept and resent with every turn
    const instructions = input.system ?? kept?.instructions;
    const reply = await deps.ask({
      model: deps.model(input.model), ...(instructions ? { instructions } : {}), input: said,
    }, report);
    if (reply.usage) report?.(reply.usage);
    // kept only once the turn is whole
    const items = [...said, { role: 'assistant', content: [{ type: 'output_text', text: reply.text }] }];
    talks.set(id, { items, ...(instructions ? { instructions } : {}) });
    return { text: reply.text, conversation: id, ...(reply.tokens !== undefined ? { tokens: reply.tokens } : {}) };
  }
  /** #2275: a conversation the app has finished with is dropped here too. */
  const release = (id: string) => { talks.delete(id); };
  return Object.assign(converse, { release });
}
