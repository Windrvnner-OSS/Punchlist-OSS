import { updateQaLog } from '../../src/app/qaLog';
import type { FolderRuntime } from '../../src/host/runtime';
import { ok, type Result } from '../../src/domain/result';

type Request =
  | ['thread', string]
  | ['proposed', { key: string; messageId: string }]
  | ['questions']
  | ['update log', string];

export function unattendedRequest({ store }: FolderRuntime, request: Request): Promise<Result<unknown>> | undefined {
  switch (request[0]) {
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
    case 'questions':
      return Promise.resolve(ok(store.get().questions));
    case 'update log':
      return updateQaLog(store, request[1]).then(ok);
  }
}
