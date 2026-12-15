/**
 * A chat's earlier messages on the Claude Messages API, and the provider's own compaction of them
 * (https://platform.claude.com/docs/en/build-with-claude/compaction-threshold). The same fields go to Bedrock's
 * InvokeModel body (https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-compaction.html).
 */
import type Anthropic from '@anthropic-ai/sdk';
import { asData } from './documentData';
import type { Earlier, TokenUse } from './service';

export const COMPACTION_BETA = 'compact-2026-01-12';
/** the API: "`value` must be at least 50,000 tokens" (platform.claude.com compaction-threshold, trigger table) */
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

/** the most messages one request may hold (Bedrock's published Messages API limit) */
const MAX_MESSAGES = 2_000;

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
  // Bedrock takes at most 2,000 messages a request; the new question is one of them, and the full chat stays saved
  const room = MAX_MESSAGES - 1;
  const kept = messages.slice(-room);
  if (kept[0]?.role !== 'assistant') return kept;
  return [{ role: 'user', content: CHAT_BEGINS }, ...kept.slice(-(room - 1))];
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

/**
 * the compaction blocks of a reply, as the API returned them: they go back unmodified with the next turn. One with a
 * null `content` is a compaction that failed; the API ignores it and the messages it would replace stay.
 */
export function compactionBlocks(
  content: readonly { type: string; content?: unknown }[],
): Anthropic.ContentBlockParam[] {
  const made = content.filter((block) => block.type === 'compaction' && block.content != null);
  return made as unknown as Anthropic.ContentBlockParam[];
}

type Iteration = { type?: string; input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null;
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

/** whether this reply came with a new compaction (the API lists one iteration of that type only then) */
export const didCompact = (usage: CompactedUsage | undefined): boolean =>
  !!usage?.iterations?.some((part) => part.type === 'compaction');

/**
 * what the conversation holds after a reply: the last message iteration's input (cache reads and writes included)
 * and output, which the API gives as the effective context size after compaction (the top-level counts add every
 * message iteration up)
 */
export function heldTokens(usage: CompactedUsage): number {
  const last = usage.iterations?.filter((part) => part.type === 'message').at(-1) ?? usage;
  return last.input_tokens + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0)
    + last.output_tokens;
}
