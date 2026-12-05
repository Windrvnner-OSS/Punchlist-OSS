import { vi } from 'vitest';
import { BringInList } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { listId } from '../../src/domain/checklist';
import { ok, resultValue } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp } from './recoveryKit';

export const outside = { kind: 'outside' } as const;
export const generalId = listId('broad', '');
const sampleItems = portfolioQuestions().slice(0, 3);
type Peer = ReturnType<typeof createCatalogSession>;

export function actionData<T>(result: Awaited<ReturnType<Peer['dispatch']>>): T {
  const outcome = resultValue(result);
  if (outcome.kind !== 'action') throw new Error('Expected a checklist action result');
  return outcome.data as T;
}

export async function checklistHost(deals = 0, lines = sampleItems) {
  const app = recoveryApp();
  const { store, saved } = app;
  await store.boot();
  for (let number = 1; number <= deals; number++) {
    resultValue(await store.dispatch(CreateDeal, { name: `Deal ${number}`, folders: [] }));
  }
  const read = vi.fn<NonNullable<typeof store.services.ai.readList>>(async () => ok({
    lines: lines.map((_, index) => ({ n: index + 1, k: 'item' })),
  }));
  store.services.ai.readList = read;
  store.services.ai.reword = async () => ok([{ at: 1, text: 'Reworded second request' }]);
  const peer = createCatalogSession(store, outside);
  const preview = () => peer.dispatch({ name: 'PreviewChecklistImport', input: {
    layer: 'broad', text: lines.join('\n'), askSame: false, askReword: true,
  } });
  const apply = (previewHandle: string, choices: { remove?: number[]; useReword?: number[] } = {}) =>
    peer.dispatch({ name: 'ApplyChecklistImport', input: { previewHandle, ...choices } });
  const changeList = () => store.dispatch(BringInList, { list: {
    layer: 'broad', name: '', items: [{ text: 'An intervening list' }], file: '', fileDate: '',
  } });
  const changeListElsewhere = () => app.repo.peer.change('firmList', generalId, {
    ...store.get().firmList[generalId], items: [{ text: 'A list edited elsewhere' }], updatedAt: ELSEWHERE.at,
  }, ELSEWHERE);
  const snapshot = () => ({
    state: store.get(), shared: new Map(saved.shared.files), local: new Map(saved.local.files),
  });
  return { ...app, peer, preview, apply, read, changeList, changeListElsewhere, snapshot };
}
