/**
 * The app's own summary of a long chat, for a service that does not compact conversations itself. It follows the way
 * Open WebUI compacts a chat (backend/open_webui/utils/context_compaction.py): once the chat passes a token threshold,
 * the older messages become one summary and the last share is sent as it was written, cut before a message of the
 * person's. The full chat stays saved; only what the model is sent is shorter.
 */
import { chained } from '../domain/errors';
import { control } from '../control';
import { estimateTokens } from './agentBudget';
import { modelSummary, summarizePart } from './agentCheckpoint';
import type { AgentKit } from './agentKit';
import { withDataRule } from './documentData';
import { answerHistory } from './fencedPrompts';
import { promptIdsIn } from './recordIds';
import type { ChatSummary } from '../ports';
import type { Earlier } from './service';

/** how a summary is introduced to the model, in the prompt and as the first message sent to a service that compacts */
export const SUMMARY_LABEL = 'Summary of the earlier conversation:';

const SYSTEM = 'Summarize the supplied conversation between a person and an assistant. Keep what the person asked and '
  + 'still wants, decisions and preferences they stated, facts the assistant established, and questions still open. '
  + 'Use only identifiers in the supplied text. Return a JSON object with a nonempty summary string.';

const systemTokens = () => estimateTokens(withDataRule({ prompt: '', system: SYSTEM }).system);

/** where in the chat a kept summary's checkpoint is; -1 where it has none, or its message is no longer there */
export function checkpointAt(earlier: Earlier, summary: ChatSummary | undefined): number {
  return summary ? earlier.findIndex((message) => message.id === summary.upTo) : -1;
}

/**
 * The chat with its kept summary in place of the messages before the checkpoint (Open WebUI applies its latest
 * checkpoint before it measures a request); a checkpoint whose message is no longer in the chat is left out.
 */
export function withCheckpoint(earlier: Earlier, summary: ChatSummary | undefined): Earlier {
  const at = checkpointAt(earlier, summary);
  if (!summary || at < 0) return earlier;
  return [{ role: 'ai', text: `${SUMMARY_LABEL}\n${summary.text}` }, ...earlier.slice(at)];
}

/**
 * Keep the last `keepPercent` of the chat (at least two messages) as written and summarize what is before it, but cut
 * only before a message of the person's, so that no exchange is torn apart. This is Open WebUI's rule
 * (`_find_compaction_boundary` in backend/open_webui/utils/context_compaction.py); a later message of the person's
 * than the share starts at is still a valid cut, and so is the place before the new question.
 */
export function splitEarlier(earlier: Earlier, keepPercent: number): { older: Earlier; recent: Earlier } {
  const keep = Math.max(2, Math.floor((earlier.length * keepPercent) / 100));
  const wanted = Math.max(1, earlier.length - keep);
  // the person's next message, the new question, also starts an exchange, so one earlier exchange can be cut off
  const starts = [...earlier.flatMap((message, i) => (i > 0 && message.role === 'me' ? [i] : [])), earlier.length];
  const cut = [...starts].reverse().find((i) => i <= Math.max(wanted, starts[0] ?? 0)) ?? 0;
  return { older: earlier.slice(0, cut), recent: earlier.slice(cut) };
}

/** the fast model's summary of `older`; a summary it does not give fails the turn, with the model named */
export async function summarizeOlder(
  kit: Pick<AgentKit, 'models' | 'inputLimit' | 'askJson'>, older: Earlier,
): Promise<string> {
  const { fast } = await kit.models();
  const text = answerHistory(older);
  const summarize = modelSummary(kit, fast, new Set(promptIdsIn(text)), undefined, SYSTEM, 'chat summary');
  const limit = kit.inputLimit?.(fast) ?? control.limits.inputTokens;
  return summarizePart(text, limit, summarize, systemTokens())
    .catch((error: unknown) => { throw chained(`Cannot summarize the earlier conversation with ${fast}`, error); });
}
