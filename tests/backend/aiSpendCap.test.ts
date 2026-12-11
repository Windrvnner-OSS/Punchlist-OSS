// @vitest-environment node
import { expect, it } from 'vitest';
import { ask, deal, finding, lockUpFindingTitle, searchFor, setup, spendCap, spendCapMessage } from './aiKit';
import { distributionRisk, setupMemoReplies } from './aiCitationFixtures';

it.each(['documents', 'brief'] as const)('shows a spend cap from the chat’s %s tool', async (tool) => {
  const quota = spendCap();
  const turn = () => tool === 'brief' ? { tool: 'brief' } : searchFor('ratio');
  const s = setup(() => { throw quota; }, undefined, { talks: true, turn, toolCalls: 'native' });
  await deal(s.repo);
  await finding(s.repo, 'f_1', lockUpFindingTitle, { body: ['As written. [1]'] });
  const diagnostic = `claude (${tool === 'documents' ? 'fast' : 'standard'}): ${spendCapMessage}`;
  expect(await s.ai.answer(ask('Catch me up on the lock-up ratio'))).toEqual({
    ok: false,
    error: {
      kind: 'unreachable',
      reason: 'quota',
      message: diagnostic,
      cause: diagnostic,
    },
  });
  expect(s.turns).toHaveLength(1);
});

it('stops the memo when a risk write-up hits a spend cap', async () => {
  const quota = spendCap();
  const s = await setupMemoReplies([distributionRisk], () => { throw quota; });
  const diagnostic = `claude (standard): ${spendCapMessage}`;
  expect(await s.ai.memo!('d1')).toEqual({
    ok: false,
    error: {
      kind: 'unreachable',
      reason: 'quota',
      message: diagnostic,
      cause: diagnostic,
    },
  });
});
