// @vitest-environment node
import { expect, it } from 'vitest';
import { ask, deal, finding, searchFor, setup } from './aiKit';
import { distributionRisk, setupMemoReplies } from './aiCitationFixtures';

const message = 'Spend limit reached. Resets at 00:00 UTC.';
const spendCap = () => Object.assign(new Error(message), { code: 'unreachable', reason: 'quota' });

it.each(['documents', 'brief'] as const)('shows a spend cap from the chat’s %s tool', async (tool) => {
  const quota = spendCap();
  const turn = () => tool === 'brief' ? { tool: 'brief' } : searchFor('ratio');
  const s = setup(() => { throw quota; }, undefined, { talks: true, turn, toolCalls: 'native' });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
  const diagnostic = `claude (${tool === 'documents' ? 'fast' : 'standard'}): ${message}`;
  expect(await s.ai.answer(ask('Catch me up on the lock-up ratio'))).toMatchObject({
    ok: false,
    error: {
      kind: 'unreachable',
      reason: 'quota',
      message: expect.stringContaining(diagnostic),
      cause: expect.stringContaining(diagnostic),
    },
  });
  expect(s.turns).toHaveLength(1);
});

it('stops the memo when a risk write-up hits a spend cap', async () => {
  const quota = spendCap();
  const s = await setupMemoReplies([distributionRisk], () => { throw quota; });
  const diagnostic = `claude (standard): ${message}`;
  expect(await s.ai.memo!('d1')).toMatchObject({
    ok: false,
    error: {
      kind: 'unreachable',
      reason: 'quota',
      message: expect.stringContaining(diagnostic),
      cause: expect.stringContaining(diagnostic),
    },
  });
});
