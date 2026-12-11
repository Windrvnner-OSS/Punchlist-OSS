// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../host/hostLifecycleHarness';
import { prepareDraft, withSeededQuestion } from './actionConfirmationFixture';

test('draft replacement asks before overwriting a saved response', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const response = 'Original response from the team';
    const { peer, draft } = await prepareDraft(store, questionId, response);
    const { repo } = store.services;
    const expected = { response, draft };
    const preview = resultValue(await peer.dispatch({ name: 'AcceptDraft', input: { dealId, questionId } }));
    expect(preview).toMatchObject({ kind: 'confirmation', stage: 'approve', impact: { response } });
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject(expected);
    expect(resultValue(await peer.confirm(preview.receipt, { kind: 'cancel' }))).toEqual({ kind: 'canceled' });
    expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject(expected);
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
