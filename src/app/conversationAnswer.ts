import { FINDING_LINKS, withoutMarkers } from '../domain/cite';
import { Ask } from './actions/ask';
import { checkedOffer } from './answerOffer';
import { followResearch, setResearchSteps } from './chatResearch';
import { startConversationRun } from './conversationRuns';
import { convKey, dealIdOf, type Scope } from './conversationScope';
import { addTaken } from './pastedQuestions';
import { settled } from './settled';
import type { Message } from './state';
import type { Store } from './store';
import { proposeQuestion } from './suggestedQuestion';
import { carriedThread } from './threads';

export async function answer(
  store: Store, scope: Scope, messageId: string, text: string, prior: Message[],
  attachments: { doc: string; docId: string }[],
) {
  const key = convKey(scope);
  const isPendingReply = (message: Message) =>
    message.id === messageId && message.role === 'ai' && message.state === 'pending';
  const pending = store.get().threads[key]?.find(isPendingReply);
  if (!pending) return;
  const run = startConversationRun(store, key, pending);
  const ai = store.services.ai;
  // The Researching view shows these steps beside the message while the agent works.
  let following = !!ai.research;
  if (following) {
    store.track(followResearch(store, (id) => ai.research!(id), messageId, () => following && run.current(),
      (research) => setResearchSteps(store, messageId, research)));
  }
  const r = await settled(() => Ask.run(store, {
    dealId: dealIdOf(scope),
    findingId: scope.kind === 'finding' ? scope.findingId : undefined,
    questionId: scope.kind === 'question' ? scope.questionId : undefined,
    message: text, history: prior.filter((m) => m.state === 'done').map((m) => ({ role: m.role, text: m.text })),
    attachments, runId: messageId, conversation: key,
    // the model service's conversation, as the last answer left it, is carried on
    ...((t) => (t ? { thread: t } : {}))(carriedThread(prior)),
  })).finally(() => {
    following = false;
    if (run.current()) setResearchSteps(store, messageId, null);
  });
  // apply only to the message this request was made for, if it is still pending
  const list = store.get().threads[key] ?? [];
  const stillPending = run.current() && list.some(isPendingReply);
  run.finish();
  if (!stillPending) return;
  store.setThread(key, list.map((message) => isPendingReply(message) ? answered(store, scope, message, r) : message));
  if (r.ok && scope.kind === 'deal') await addTaken(store, scope.dealId, r.value.questions ?? [], messageId);
  if (r.ok) await proposeFor(store, scope, messageId);
}

/** Once an answer on a deal's or a finding's conversation finishes, the model proposes an open question (#1120). */
async function proposeFor(store: Store, scope: Scope, messageId: string) {
  if (scope.kind !== 'deal' && scope.kind !== 'finding') return;
  const list = store.get().threads[convKey(scope)] ?? [];
  const answer = list.find((m) => m.id === messageId);
  if (answer) await proposeQuestion(store, scope.dealId, messageId, answerText(answer), answeredTexts(list));
}

/** The texts of a conversation's answers as they leave it, which a suggested question's response may already be. */
export const answeredTexts = (list: Message[]) => new Set(list.map((m) => answerText(m)));

type Replied = Awaited<ReturnType<Store['services']['ai']['answer']>>;

/**
 * The pending message once its reply is in: the answer, with what the agent did, its conversation, and the action it
 * offered once checked (none when it offered none or the offer does not check out); or failed.
 */
function answered(store: Store, scope: Scope, pending: Message, replied: Replied): Message {
  if (!replied.ok) return { ...pending, state: 'failed' };
  const { text, sources, research, thread } = replied.value;
  const offer = checkedOffer(store.get(), scope, replied.value.offer);
  return {
    ...pending, text, sources, ...(research ? { research } : {}), ...(thread ? { thread } : {}),
    ...(offer ? { offer } : {}), state: 'done',
  };
}

/** Answer text for a response or question, with finding links as words and citation markers removed. */
export const withoutFindingLinks = (text: string) => text.replace(FINDING_LINKS, '$1');
export const answerText = (m: Message) => withoutMarkers(withoutFindingLinks(m.text), m.sources?.length ?? 0);
