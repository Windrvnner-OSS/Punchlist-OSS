import { expect, it, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { MemoryLocal } from '../adapters/local';
import { localConversations } from '../../src/app/threads';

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

it('notes invalid stored handles without losing the message', async () => {
  const local = new MemoryLocal();
  const answer = { id: 'a1', role: 'ai', state: 'done', text: 'The answer', at: '2026-11-19' } as const;
  const thread = { id: 'remote', model: 'test', tokens: 1, opened: [] };
  local.write('threads', { 'deal:d1:c1': [{ ...answer, thread: { ...thread, listedHandles: 'bad' } }] });
  const note = vi.fn();
  installErrorNotes(note);
  try {
    const loaded = await localConversations(local).load();
    expect(loaded).toMatchObject({ ok: true, value: { 'deal:d1:c1': [{ ...answer, thread }] } });
    expect(note).toHaveBeenCalledOnce();
    expect(note.mock.calls[0][0].text).toContain('invalid_type');
  } finally {
    installErrorNotes(undefined);
  }
});
