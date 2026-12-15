/**
 * A conversation on the ChatGPT account service (#1739). The service keeps nothing between calls, so the conversation
 * is kept here and every turn sends all of it again, like the chat-completions route does for a server that keeps none
 * (src/backend/openai.ts). After a restart it is gone, and the app carries on in a new conversation with the
 * transcript attached. Tools are declared natively, as the Responses API takes them: each call the model makes is
 * kept as a `function_call` item and answered by a `function_call_output` item on the next turn. A service that
 * refuses tools is stepped down from by the app (src/backend/ai.ts), which calls them in the reply text instead.
 */
import { SERVICE } from '../control';
import { hasMemoryTool, hasUserMessage, RESULT_IN_MESSAGE, toolResultText } from './service';
import type { ConverseInput, Conversed, ReportUse, TokenUse, ToolCall, ToolSpec } from './service';

type Item = Record<string, unknown>;
type Answer = { text: string; tokens?: number; usage?: TokenUse; calls?: ToolCall[]; reasoning?: Item[] };
/** `reasoning` and `calls` are the last turn's, still to be answered */
type Talk = { items: Item[]; instructions?: string; calls: ToolCall[]; reasoning: Item[] };

/** a tool as the Responses API declares it: flat, with the name and schema at the top (as Codex sends it) */
const declared = (tool: ToolSpec) => ({
  type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false,
});

const assistantSaid = (text: string): Item => ({ role: 'assistant', content: [{ type: 'output_text', text }] });

/** a call the model made, resent as it wrote it, followed by the answer to it */
function answeredCall(call: ToolCall, results: ConverseInput['results']): Item[] {
  const written = call.raw ?? call.unreadable ?? JSON.stringify(call.args);
  const result = results?.find((r) => r.id === call.id);
  const output = result ? toolResultText(result) : RESULT_IN_MESSAGE;
  return [
    { type: 'function_call', call_id: call.id, name: call.name, arguments: written },
    { type: 'function_call_output', call_id: call.id, output },
  ];
}

export function planConversations(deps: {
  ask: (payload: Record<string, unknown>, reportFailed?: ReportUse) => Promise<Answer>;
  parts: (files: string[] | undefined, prompt: string) => unknown[];
  model: (tier: string) => string;
}) {
  const talks = new Map<string, Talk>();
  let count = 0;
  async function converse(input: ConverseInput, report?: ReportUse): Promise<Conversed> {
    let id = input.conversation;
    const kept = id ? talks.get(id) : undefined;
    if (id && !kept) throw Object.assign(new Error(`${SERVICE} no longer has this conversation`), { code: 'gone' });
    if (!id) id = `plan_talk_${++count}_${Date.now().toString(36)}`;
    const answered = [
      ...(kept?.reasoning ?? []), ...(kept?.calls ?? []).flatMap((call) => answeredCall(call, input.results)),
    ];
    const said: Item[] = [...(kept?.items ?? []), ...answered];
    if (hasUserMessage(input)) said.push({ role: 'user', content: deps.parts(input.files, input.prompt) });
    // the app sends its instructions on the first turn only, so they are kept and resent with every turn
    const instructions = input.system ?? kept?.instructions;
    const tools = input.tools?.length
      ? {
        tools: input.tools.map(declared), tool_choice: 'auto', include: ['reasoning.encrypted_content'],
        // The memory conversation runs every call. Other agents run one call per turn.
        ...(!hasMemoryTool(input.tools) ? { parallel_tool_calls: false } : {}),
      }
      : {};
    const reply = await deps.ask({
      model: deps.model(input.model), ...(instructions ? { instructions } : {}), input: said, ...tools,
    }, report);
    if (reply.usage) report?.(reply.usage);
    const calls = reply.calls ?? [];
    // kept only once the turn is whole
    const spoken = reply.text || !calls.length ? [assistantSaid(reply.text)] : [];
    const reasoning = calls.length ? reply.reasoning ?? [] : [];
    talks.set(id, { items: [...said, ...spoken], calls, reasoning, ...(instructions ? { instructions } : {}) });
    return {
      text: reply.text, conversation: id, ...(reply.tokens !== undefined ? { tokens: reply.tokens } : {}),
      ...(calls.length ? { calls } : {}),
    };
  }
  /** #2275: a conversation the app has finished with is dropped here too. */
  const release = (id: string) => { talks.delete(id); };
  return Object.assign(converse, { release });
}
