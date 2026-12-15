import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { derivedId } from '../../src/domain/derivedId';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { Operation } from '../../src/domain/model';
import { ELSEWHERE } from '../adapters/memRepo';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal } from './recoveryKit';

vi.setConfig(processDeadlines('testTimeout'));

it('retains all interrupted actions through recovery in a deal of 2,000 questions with 104 conflicts', async () => {
  const before = recoveryApp();
  const dealId = await recoveryDeal(before);
  const texts = portfolioQuestions().slice(0, 2000);
  const { rows } = prepareImport(texts.map((text) => [text]), suggestMapping(['Question']));
  expect(await before.store.dispatch(ImportQuestions, { dealId, rows })).toMatchObject({ ok: true });
  for (const q of Object.values(before.store.get().questions).slice(0, 104)) {
    const peer = { ...q, response: 'Counsel is confirming the executed instrument.' };
    before.repo.peer.edit('question', q.id, peer, ELSEWHERE);
  }
  const ops = texts.slice(0, 11).map((text) => Operation.parse({
    id: derivedId('op', [text]), command: 'CreateQuestion', startedAt: ELSEWHERE.at,
    state: 'pending', input: { dealId, text }, targets: [],
  }));
  expect(await before.repo.transaction({ writes: ops.map((op) => ({
    kind: 'op', id: op.id, data: op, expectedRev: null,
  })) })).toMatchObject({ ok: true });
  before.store.closing();
  await before.repo.close();
  const after = recoveryApp(before.saved);
  try {
    await after.store.boot();
    await after.store.loadDeal(dealId, { gaps: false });
    const state = after.store.get();
    expect(Object.keys(state.conflicts)).toHaveLength(104);
    expect(Object.keys(state.questions)).toHaveLength(2000);
    const ids = ops.map((op) => op.id);
    const interrupted = () => after.store.interruptedOps().map(({ id }) => id);
    expect(interrupted()).toEqual(ids);
    expect(await after.store.retryOp(ids[0])).toMatchObject({ ok: true });
    expect(interrupted()).toEqual(ids.slice(1));
  } finally {
    after.store.closing();
    await after.repo.close();
  }
});
