import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { localConversations } from '../../src/app/threads';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { memFolder } from '../adapters/memFolder';

it('keeps conversations and valid suggestion facts when a sibling fact is damaged', async () => {
  const local = new MemoryLocal();
  const conversations = localConversations(local);
  const answer = { id: 'a1', role: 'ai', state: 'done', text: 'The answer', at: '2026-11-19' } as const;
  await conversations.save('deal:d1:c1', [answer]);
  const proposal = { answer: 'a1', question: 'q1', text: 'Original wording?', proposed: true, order: 0 } as const;
  const dismissal = { answer: 'a1', question: 'q1', putAway: true } as const;
  local.write('threadsSuggested', { 'deal:d1:c1': [proposal, { ...dismissal, putAway: 'bad' }] });
  expect(await conversations.loadSuggested()).toEqual({ ok: true, value: { 'deal:d1:c1': [proposal] } });
  expect(await conversations.saveSuggested('deal:d1:c1', dismissal)).toEqual({ ok: true, value: undefined });
  const reopened = localConversations(local);
  expect(await reopened.load()).toMatchObject({ ok: true, value: { 'deal:d1:c1': [answer] } });
  expect(await reopened.loadSuggested()).toEqual({
    ok: true, value: { 'deal:d1:c1': [{ ...proposal, ...dismissal }] },
  });
});

it('forwards message and suggestion storage notifications', () => {
  const local = new MemoryLocal();
  const unsubscribe = vi.fn();
  const watch = vi.fn<(notify: (key: string) => void) => () => void>().mockReturnValue(unsubscribe);
  const conversations = localConversations(Object.assign(local, { watch }));
  const changed = vi.fn();
  const stop = conversations.watch!(changed);
  const notify = watch.mock.calls[0][0];
  notify('prefs');
  expect(changed).not.toHaveBeenCalled();
  notify('threads');
  notify('threadsSuggested');
  expect(changed).toHaveBeenCalledTimes(2);
  stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('keeps a malformed conversation when saving a different conversation', async () => {
  const local = new MemoryLocal();
  const damaged = { current: [{ id: 'a1', text: 'Saved words', state: 'unknown' }] };
  local.write('threads', damaged);
  expect(await localConversations(local).save('other', [])).toMatchObject({ ok: true });
  expect(local.read('threads')).toEqual({ ...damaged, other: [] });
});

it('sets aside the exact preferences before replacing a malformed conversation', async () => {
  const files = memFolder();
  const original = '{ "threads": {"current":{"text":"Saved words"}}, "prefs":{"model":"fast"} }';
  files.write('preferences.json', original);
  const local = hostPreferences(files, vi.fn());
  expect(await localConversations(local).save('current', [])).toMatchObject({ ok: true });
  const copies = files.list().filter((name) => name.startsWith('preferences.json.damaged-'));
  expect(copies.map((name) => files.read(name))).toEqual([original]);
  expect(local.read('threads')).toEqual({ current: [] });
});

it('keeps malformed sibling suggestion facts when appending a new one', async () => {
  const local = new MemoryLocal();
  const damaged = { answer: 'a1', question: 'q1', text: 'Earlier wording', putAway: 'bad' };
  const proposal = { answer: 'a2', question: 'q2', text: 'Original wording?', proposed: true, order: 0 } as const;
  local.write('threadsSuggested', { current: [damaged] });
  expect(await localConversations(local).saveSuggested('current', proposal)).toMatchObject({ ok: true });
  expect(local.read('threadsSuggested')).toEqual({ current: [damaged, proposal] });
});

it('keeps readable messages visible beside unreadable slots during a local conversation save', async () => {
  const local = new MemoryLocal();
  const earlier = { id: 'a1', role: 'me', state: 'done', text: 'Saved words', at: '2026-11-19' } as const;
  const reply = { id: 'a2', role: 'ai', state: 'done', text: 'The answer', at: '2026-11-19' } as const;
  local.write('threads', { current: [earlier, null] });
  const conversations = localConversations(local);
  expect.soft(await conversations.load()).toEqual({ ok: true, value: { current: [earlier] } });
  expect(await conversations.save('current', [reply])).toMatchObject({ ok: true });
  expect(local.read('threads')).toEqual({ current: [earlier, null, reply] });
  expect(await conversations.load()).toEqual({ ok: true, value: { current: [earlier, reply] } });
});
