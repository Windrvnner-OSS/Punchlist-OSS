import { afterEach, expect, it, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { noteQuarantined, noteUnreadableVersions, effectOutcome } from '../../src/app/storeQuarantine';
import type { Loaded } from '../../src/ports';

afterEach(() => installErrorNotes(undefined));

const version = (id: string, data: unknown) => ({ id, by: 'u', from: 'pc', at: '2026-01-01', data });

it('names the record and revision of a quarantined stored record', () => {
  const notes = vi.fn();
  installErrorNotes(notes);
  noteQuarantined('deal', 'deal-7', 4, 'no data');
  expect(notes).toHaveBeenCalledTimes(1);
  const { what, text } = notes.mock.calls[0][0];
  expect(what).toContain('deal-7');
  expect(what).toContain('revision 4');
  expect(text).toBe('no data');
});

it('notes the schema issues of every unreadable version of a clashing record, among 2,400 records', () => {
  const notes = vi.fn();
  installErrorNotes(notes);
  let unreadable = 0;
  for (let n = 0; n < 2400; n++) {
    const clash = n % 100 === 0;
    const loaded = {
      kind: 'deal', id: `deal-${n}`, rev: 2, envelope: { data: {} },
      conflict: clash ? [version('a', { name: false }), version('b', { counterparty: false })] : undefined,
    } as unknown as Loaded;
    if (loaded.conflict) { noteUnreadableVersions('deal', loaded); unreadable++; }
  }
  expect(unreadable).toBe(24);
  expect(notes).toHaveBeenCalledTimes(48);
  const [{ what, text }] = notes.mock.calls[0];
  expect(what).toMatch(/deal-0.*version a/s);
  expect(text).toMatch(/name/);
});

it('turns an effect that threw into a failed result and lets a stop pass', async () => {
  const failed = await effectOutcome(async () => { throw new Error('boom'); }, {} as never, 'op');
  expect(failed.ok).toBe(false);
  const stop = Object.assign(new Error('stopped'), { stopCut: true });
  await expect(effectOutcome(async () => { throw stop; }, {} as never, 'op')).rejects.toBe(stop);
});
