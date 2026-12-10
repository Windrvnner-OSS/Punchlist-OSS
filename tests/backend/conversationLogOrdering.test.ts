// @vitest-environment node
import { expect, it } from 'vitest';
import { merged, unanswered } from '../../src/app/threads';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealConversation } from '../../src/backend/conversationSave';
import { publishedName } from '../../src/backend/sealedSave';
import { resultValue } from '../../src/domain/result';
import type { KeptMessage } from '../../src/ports';
import { Mem } from './reviewKit';

const clock = () => '2026-11-13T09:00:00.000Z';
const msg = (id: string, role: KeptMessage['role'], text: string, at: string): KeptMessage =>
  ({ id, role, text, state: 'done', at });

it('replays equal-time saves in event order', async () => {
  const at = clock();
  const store = conversationLog({ shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'test', clock });
  const key = 'all:c1';
  const first = msg('m1', 'me', 'First question', at);
  const second = msg('m3', 'me', 'Second question', at);
  const firstAnswer = msg('m2', 'ai', 'First answer', at);
  const secondAnswer = msg('m4', 'ai', 'Second answer', at);
  expect(await store.save(key, [first, firstAnswer, second, secondAnswer])).toEqual({ ok: true, value: undefined });
  const loaded = resultValue(await store.load())[key];
  expect(loaded).toMatchObject([first, firstAnswer, second, secondAnswer]);
  expect(merged([], [first, firstAnswer, second, secondAnswer]).list).toEqual([
    first, { id: unanswered(first.id), role: 'ai', at, state: 'failed', text: '' }, second, secondAnswer,
  ]);
});

it('keeps separate same-ID saves visible without an explicit replacement link', async () => {
  const shared = new Mem();
  const key = 'all:siblings';
  const open = (_installId: string) =>
    conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'test', clock });
  await open('first').save(key, [msg('reply', 'ai', 'First version', clock())]);
  await open('second').save(key, [msg('reply', 'ai', 'Second version', clock())]);
  expect(resultValue(await open('reader').load())[key].map((message) => message.text))
    .toEqual(['First version', 'Second version']);
});

it('refuses a write after replaying the last safe counter from a suggestion', async () => {
  const shared = new Mem();
  const key = 'all:exhausted';
  const last = sealConversation('test', key, clock(), [
    { s: { answer: 'reply', question: 'question', text: 'Is it signed?', proposed: true, order: 0 } },
  ], Number.MAX_SAFE_INTEGER);
  shared.publishExclusiveBytes(publishedName(last), last.bytes);
  const store = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'test', clock });
  const result = await store.save(key, [msg('reply', 'ai', 'Must not wrap the counter', clock())]);
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/counter exhausted/i) } });
  expect(shared.list()).toContain(publishedName(last));
  expect(shared.list()).toHaveLength(1);
});
