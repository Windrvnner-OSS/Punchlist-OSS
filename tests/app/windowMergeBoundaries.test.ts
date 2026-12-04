// @vitest-environment node
import { MemoryLocal } from '../../src/adapters/local';
import { expect, test, vi } from 'vitest';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { responseMergeView } from '../../src/app/drafting';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';
import { boundaries, crossBoundary } from './windowBoundaryFixture';
import { keepResponseLog } from './windowMergeFixture';

initializeKeptText(new MemoryLocal());

const changes = [...boundaries, 'new log', 'peer response'] as const;

test.each(changes)('discards a deferred merge after %s', async (change) => {
  const reply = gate<ReturnType<typeof ok<{ text: string }>>>();
  const { store } = make({ ai: { merge: () => reply.promise } });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'App text' }));
    const shown = await keepResponseLog(store, dealId, questionId);
    resultValue(await windowCatalog(store).dispatch({
      name: 'SelectResponseMerge', input: { ...shown, again: false },
    }));
    expect(responseMergeView(questionId).busy).toBe(true);
    let restore = () => {};
    if (change === 'new log') {
      const last = store.get().deals[dealId].qaLogs[0].last!;
      resultValue(await store.dispatch(RecordQaLogExport, {
        dealId, name: 'QA', last: { ...last, at: '2026-11-21T11:00:00.000Z' },
      }));
    } else if (change === 'peer response') {
      resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'Newer response' }));
    } else {
      restore = crossBoundary(store, change);
    }
    try {
      reply.resolve(ok({ text: 'Obsolete merge' }));
      await vi.waitFor(() => expect(responseMergeView(questionId).busy).toBe(false));
      expect(responseMergeView(questionId).draft).toBeUndefined();
    } finally {
      restore();
    }
  } finally {
    reply.resolve(ok({ text: 'Obsolete merge' }));
    await store.quiesce();
  }
});
