import { scopeOfKey, type Scope } from './conversationScope';
import type { Message, State } from './state';
import { answerText } from './threads';

/** A saved conversation summary for chats. */
export interface PastConversation {
  key: string;
  scope: Scope;
  dealId?: string;
  about?: string;
  title: string;
  preview: string;
  at: string;
  firstAt: string;
  words: string;
  state: Message['state'];
}
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
/**
 * Every conversation with something asked in it, newest first. Those of a deal that has been deleted are left out.
 * The title is the first question; the preview is the start of the latest answer.
 */
export function pastConversations(s: State): PastConversation[] {
  const out: PastConversation[] = [];
  for (const [key, list] of Object.entries(s.threads)) {
    const scope = scopeOfKey(key);
    if (!scope || !Array.isArray(list)) continue;
    const first = list.find((m) => m.role === 'me');
    if (!first) continue;
    const dealId = scope.kind === 'all' ? undefined : scope.dealId;
    if (dealId && !Object.hasOwn(s.deals, dealId)) continue;
    const last = list[list.length - 1];
    const reply = [...list].reverse().find((message) => message.role === 'ai');
    out.push({
      key, scope, dealId, about: conversationAbout(s, scope), title: oneLine(first.text), preview: replyPreview(reply),
      at: last.at, firstAt: first.at, words: list.map((m) => m.text).join(' ').toLowerCase(),
      state: reply?.state ?? 'done',
    });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

function replyPreview(reply: Message | undefined) {
  if (!reply) return '';
  if (reply.state === 'pending') return 'Answering…';
  if (reply.state === 'failed') return 'Couldn’t get an answer';
  return oneLine(answerText(reply));
}

function conversationAbout(state: State, scope: Scope): string | undefined {
  if (scope.kind === 'finding') return state.findings[scope.findingId]?.title ?? 'Finding';
  if (scope.kind === 'question') {
    const question = state.questions[scope.questionId];
    return question ? `Q${question.n}` : 'Question';
  }
}

