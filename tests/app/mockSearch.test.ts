// The browser build's stand-in for chat shows a first search of a few words, as a model would choose, not the question.
import { it, expect } from 'vitest';
import { mockAi } from '../../src/adapters/mocks';

it('the mock chat answer shows a first search of a few words, never the whole question', async () => {
  const message = 'What does the credit agreement say about the lock-up ratio and distributions to the sponsor?';
  const r = await mockAi({ latency: [0, 0] }).answer({ message, history: [], model: 'm' });
  const first = r.ok && r.value.research?.steps[0].text;
  expect(first).toBe('Searched documents, findings and Q&A for “credit agreement about”');
});
