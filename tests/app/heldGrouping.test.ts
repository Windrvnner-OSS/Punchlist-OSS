// @vitest-environment node
// A held draft is grouped as "in versions" by the refusal's flag, never by the word in its message.
import { expect, it } from 'vitest';
import { make } from './importKit';

type Held = { versions: boolean };
type Inside = {
  sayHeld(op: string, input: unknown, error: unknown): void;
  heldToSay: Map<string, Held>;
};

it('groups by the versions flag whatever the message says', async () => {
  const { store } = make();
  await store.boot();
  const inside = store as unknown as Inside;
  inside.sayHeld('op-flag', {}, { kind: 'rejected', message: 'Refused', versions: true });
  inside.sayHeld('op-word', {}, { kind: 'rejected', message: 'It has versions to look at' });
  expect(inside.heldToSay.get('op-flag')?.versions).toBe(true);
  expect(inside.heldToSay.get('op-word')?.versions).toBe(false);
});
