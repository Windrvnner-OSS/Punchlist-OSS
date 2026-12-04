import { submitConversation } from '../../src/app/conversations';
import { windowCatalog } from '../../src/app/windowCatalog';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { updateQaLog } from '../../src/app/qaLog';
import type { FolderRuntime } from '../../src/host/runtime';
import { ok, type Result } from '../../src/domain/result';

type Request =
  | ['chat', { dealId: string; text: string; attachments?: { doc: string; docId: string }[] }]
  | ['thread', string]
  | ['proposed', { key: string; messageId: string }]
  | ['retry answer', { dealId: string; messageId: string }]
  | ['draft all', string]
  | ['questions']
  | ['draft retry', { dealId: string; questionId: string }]
  | ['update log', string];

export function unattendedRequest({ store }: FolderRuntime, request: Request): Promise<Result<unknown>> | undefined {
  switch (request[0]) {
    case 'chat': {
      const { dealId, text, attachments } = request[1];
      return store.loadDeal(dealId, { gaps: false }).then(() =>
        submitConversation(store, { scope: { kind: 'deal', dealId }, text, attachments }));
    }
    case 'thread':
      return Promise.resolve(store.conversationsRestored()).then(() => ok(store.get().threads[request[1]]));
    case 'proposed':
      return (async () => {
        const { key, messageId } = request[1];
        const entries = (state: ReturnType<typeof store.get>) =>
          (state.suggested[key] ?? []).filter((entry) => entry.answer === messageId && entry.proposed);
        if (!entries(store.get()).length) {
          await new Promise<void>((resolve) => {
            const off = store.subscribe((state) => {
              if (!entries(state).length) return;
              off();
              resolve();
            });
          });
        }
        return ok(entries(store.get()));
      })();
    case 'retry answer': {
      const { dealId, messageId } = request[1];
      return windowCatalog(store).dispatch({
        name: 'RetryConversation', input: { scope: { kind: 'deal', dealId }, messageId },
      });
    }
    case 'draft all':
      return store.loadDeal(request[1], { gaps: false }).then(() => runDraftAll(store, request[1]));
    case 'questions':
      return Promise.resolve(ok(store.get().questions));
    case 'draft retry':
      return RequestQuestionDraft.run(store, request[1]);
    case 'update log':
      return updateQaLog(store, request[1]).then(ok);
  }
}
