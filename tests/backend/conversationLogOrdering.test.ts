// @vitest-environment node
import { expect, it } from 'vitest';
import { merged, unanswered } from '../../src/app/threads';
import { conversationLog } from '../../src/backend/conversationLog';
import { resultValue } from '../../src/domain/result';
import type { KeptMessage } from '../../src/ports';
import { Mem } from './reviewKit';

const clock = () => '2026-11-13T09:00:00.000Z';
const msg = (id: string, role: KeptMessage['role'], text: string, at: string): KeptMessage =>
  ({ id, role, text, state: 'done', at });

it('groups equal-time answers after the second question on load and merge', async () => {
  const at = clock();
  const store = conversationLog({ shared: new Mem(), local: new Mem(), installId: 'pc', user: () => 'test', clock });
  const key = 'all:c1';
  const first = msg('m1', 'me', 'First question', at);
  const second = msg('m3', 'me', 'Second question', at);
  const firstAnswer = msg('m2', 'ai', 'First answer', at);
  const secondAnswer = msg('m4', 'ai', 'Second answer', at);
  expect(await store.save(key, [first, firstAnswer, second, secondAnswer])).toEqual({ ok: true, value: undefined });
  const loaded = resultValue(await store.load())[key];
  expect(loaded).toEqual([first, second, firstAnswer, secondAnswer]);
  expect(merged([], [first, firstAnswer, second, secondAnswer]).list).toEqual([
    first, { id: unanswered(first.id), role: 'ai', at, state: 'failed', text: '' }, second, secondAnswer,
  ]);
  expect(merged(loaded, []).list).toEqual(merged([], [first, firstAnswer, second, secondAnswer]).list);
});
