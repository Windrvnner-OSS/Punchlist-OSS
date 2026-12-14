/**
 * A chat's earlier messages on the Claude Messages API, and the provider's own compaction of them
 * (https://platform.claude.com/docs/en/build-with-claude/compaction-threshold). The same fields go to Bedrock's
 * InvokeModel body (https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-compaction.html).
 */
import type Anthropic from '@anthropic-ai/sdk';
import { asData } from './documentData';
import type { Earlier, TokenUse } from './service';

export const COMPACTION_BETA = 'compact-2026-01-12';
/** the lowest trigger the API accepts for this kind of compaction */
/** the least the API accepts as a trigger (tokens) */
export const LOWEST_TRIGGER = 50_000;
/** said first when a chat's first message is the model's, since the API's first message is the person's */
const CHAT_BEGINS = 'The earlier conversation begins here.';

export function compactionFields(trigger: number) {
  return {
    betas: [COMPACTION_BETA],
    context_management: {
      edits: [{
        type: 'compact_20260112' as const,
        trigger: { type: 'input_tokens' as const, value: Math.max(LOWEST_TRIGGER, trigger) },
      }],
    },
  };
}

/**
 * The earlier chat as the API's alternating messages. The model's earlier replies are fenced as data, since they can
 * repeat text from documents (decisions: Document and file text is data); the person's own words are not.
 */
export function seededMessages(earlier: Earlier): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  for (const { role, text } of earlier) {
    const as = role === 'me' ? 'user' : 'assistant';
    const content = role === 'me' ? text : asData(text);
    const last = messages.at(-1);
    if (last?.role === as) last.content = `${last.content as string}\n\n${content}`;
    else messages.push({ role: as, content });
  }
  return messages[0]?.role === 'assistant' ? [{ role: 'user', content: CHAT_BEGINS }, ...messages] : messages;
}

export type Compaction = ReturnType<typeof compactionFields>;

/** the request with the compaction edit in its body, for the SDK (the beta goes in a header) and for cloud routes */
export function withCompaction<T extends object>(input: T, { context_management }: Compaction): T {
  return { ...input, context_management };
}

/** the next user turn after the messages kept so far: joined to the last message if that is the person's */
export function withPrompt(
  messages: Anthropic.MessageParam[], blocks: Anthropic.ContentBlockParam[],
): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (last?.role !== 'user') return [...messages, { role: 'user', content: blocks }];
  const said: Anthropic.ContentBlockParam[] = typeof last.content === 'string'
    ? [{ type: 'text', text: last.content }] : last.content;
  return [...messages.slice(0, -1), { role: 'user', content: [...said, ...blocks] }];
}

/** the compaction blocks of a reply, as the API returned them: they go back unmodified with the next turn */
export function compactionBlocks(content: readonly { type: string }[]): Anthropic.ContentBlockParam[] {
  return content.filter((block) => block.type === 'compaction') as unknown as Anthropic.ContentBlockParam[];
}

type Iteration = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null };
type CompactedUsage = Anthropic.Usage & { iterations?: Iteration[] | null };

/** what a call was billed for: every iteration, the compaction's own among them (top-level counts leave it out) */
export function billedTokens(usage: CompactedUsage): TokenUse {
  const parts: Iteration[] = usage.iterations?.length ? usage.iterations : [usage];
  const sum = (pick: (part: Iteration) => number | null | undefined) =>
    parts.reduce((total, part) => total + (pick(part) ?? 0), 0);
  const cacheRead = sum((p) => p.cache_read_input_tokens);
  const cacheWrite = sum((p) => p.cache_creation_input_tokens);
  const input = sum((p) => p.input_tokens) + cacheRead + cacheWrite;
  return { input, output: sum((p) => p.output_tokens), cacheRead, cacheWrite };
}
