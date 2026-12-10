import { expect, it } from 'vitest';
import { answerText } from '../../src/app/threads';

it('strips absence from a chat answer without sources', () => {
  const answer = {
    id: 'answer', role: 'ai', state: 'done', at: '2026-11-09', text: 'Unknown [^5]. [^absent]',
  } as const;
  expect(answerText(answer)).toBe('Unknown [^5].');
});
