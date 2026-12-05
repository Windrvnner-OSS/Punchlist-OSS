// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateFinding, DeleteFinding } from '../../src/app/commands/findings';
import { logLinkedQuestion } from '../../src/app/windowLinkedQuestion';
import { initializeKeptText } from '../../src/app/keptText';
import { MemoryLocal } from '../../src/adapters/local';
import { resultValue } from '../../src/domain/result';
import { TEXT_MAX } from '../../src/domain/importExport';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';
import { boundaries, crossBoundary } from './windowBoundaryFixture';

initializeKeptText(new MemoryLocal());

test.each([...boundaries, 'deleted origin'] as const)('a deferred linked Ask refuses after %s', async (change) => {
  const { store } = make();
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    vi.spyOn(store, 'refreshChecklist').mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    const logging = logLinkedQuestion(store, {
      dealId, text: 'What changed?', askOrigin: { kind: 'finding', findingId, itemId: null },
    });
    await entered.promise;
    let restore = () => {};
    if (change === 'deleted origin') {
      resultValue(await store.dispatch(DeleteFinding, { dealId, findingId }));
      expect(store.get().findings[findingId]).toBeUndefined();
    } else {
      restore = crossBoundary(store, change);
    }
    try {
      release.resolve();
      expect(await logging).toMatchObject({ ok: false });
      expect(store.get().questions).toEqual({});
    } finally {
      restore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});
