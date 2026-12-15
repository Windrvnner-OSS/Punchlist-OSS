import { unreadableCall } from './agentFailures';
import { runCallsInOrder } from './agentCalls';
import { noted } from '../ports/errorNotes';
import { retrier, type RetryOptions } from './retry';
import { memoryToolSpec, runMemoryCommand } from './memoryTool';
import {
  type ConverseInput, type ModelService, type ReportUse, type ToolCall, type ToolResult,
} from './service';
import type { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';

type MemoryRequest = Pick<ConverseInput, 'model' | 'system' | 'prompt' | 'files' | 'shared' | 'cacheDocuments'> & {
  service: Pick<ModelService, 'converse' | 'release'>;
  tool: BetaLocalFilesystemMemoryTool;
  maxIterations?: number;
  report?: ReportUse;
  retry?: RetryOptions;
};

/** Keep the request and all its memory calls in the same provider conversation. */
export async function runMemoryConversation({
  service, tool, maxIterations, report, retry, model, ...opening
}: MemoryRequest): Promise<{ text: string; turns: number; capped?: true }> {
  const converse = service.converse?.bind(service);
  if (!converse) throw new Error(`Model ${model} has no conversation service for deal memory.`);
  const ask = retrier(retry);
  const tools = [memoryToolSpec];
  let input: ConverseInput = { model, tools, ...opening };
  let conversation: string | undefined;
  // A kept provider conversation may already have received a failed turn. Only the opening can start afresh.
  const first = () => ask(async () => {
    if (conversation) service.release?.(conversation);
    conversation = undefined;
    const reply = await converse(input, report);
    conversation = reply.conversation;
    return reply;
  }, (reply) => !reply.text.trim() && !reply.calls?.length);
  let turns = 0;
  let text = '';
  try {
    do {
      const reply = turns ? await converse(input, report) : await first();
      ({ text, conversation } = reply);
      turns++;
      if (!reply.calls?.length) return { text, turns };
      const results: ToolResult[] = [];
      await runCallsInOrder(reply.calls, async (call) => {
        results.push(await answerMemoryCall(tool, call));
      });
      input = { model, tools, conversation, prompt: '', results };
    } while (!maxIterations || turns < maxIterations);
    return { text, turns, capped: true };
  } finally {
    if (conversation) service.release?.(conversation);
  }
}

async function answerMemoryCall(tool: BetaLocalFilesystemMemoryTool, call: ToolCall): Promise<ToolResult> {
  const { id, name, args, unreadable } = call;
  if (name !== memoryToolSpec.name) return refusedCall(id, new Error(`Tool '${name}' not found`));
  if (unreadable !== undefined) return refusedCall(id, new Error(unreadableCall(name), { cause: unreadable }));
  return { id, ...(await runMemoryCommand(tool, args, id)) };
}

function refusedCall(id: string, error: Error): ToolResult {
  noted(error, 'running a deal memory command');
  return { id, text: `Error: ${error.message}`, isError: true };
}
