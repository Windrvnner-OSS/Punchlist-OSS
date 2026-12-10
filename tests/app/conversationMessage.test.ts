import { expect, it } from 'vitest';
import { messageTarget, selectMessage } from '../../src/app/conversationMessage';
import type { Message } from '../../src/app/state';

const completion: Message = {
  id: 'reply', role: 'ai', state: 'done', text: 'Original answer', at: '2026-01-01T00:00:00Z',
  event: { id: 'event', digest: 'original-digest' },
};
const peer: Message = {
  ...completion, state: 'pending', text: 'Peer pending version', event: { id: 'event', digest: 'peer-digest' },
};
const local: Message = { ...completion, event: undefined };

it.each([
  { scenario: 'peer first', messages: [peer, completion], target: completion, expected: completion },
  { scenario: 'peer last', messages: [completion, peer], target: completion, expected: completion },
  { scenario: 'peer has the same event ID but wrong digest', messages: [peer], target: completion },
  { scenario: 'an exact target cannot fall back to the logical ID', messages: [local, peer], target: completion },
  { scenario: 'a local-only target can match an unversioned message', messages: [peer, local], target: local,
    expected: local },
])('selects the correct occurrence when $scenario', ({ messages, target, expected }) => {
  expect(selectMessage(messages, messageTarget(target))).toBe(expected);
});
