import { afterEach, expect, it, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { noteQuarantined } from '../../src/app/storeQuarantine';
import { conflictOf } from '../../src/app/storeRecords';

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
    if (!clash) continue;
    const versions = [version('a', { name: false }), version('b', { counterparty: false })];
    const resolved = conflictOf('deal', `deal-${n}`, 2, versions);
    if (resolved?.versions.every(({ data }) => data === null)) unreadable++;
  }
  expect(unreadable).toBe(24);
  expect(notes).toHaveBeenCalledTimes(48);
  const [{ what, text }] = notes.mock.calls[0];
  expect(what).toMatch(/deal-0.*version a/s);
  expect(text).toMatch(/name/);
});

it('notes a malformed version but leaves a deletion without a snapshot quiet when another version is readable', () => {
  const notes = vi.fn();
  installErrorNotes(notes);
  const id = 'd_01HZZZZZZZZZZZZZZZZ0000001';
  const at = '2026-01-01T00:00:00.000Z';
  const deal = { id, createdAt: at, updatedAt: at, name: 'Southridge' };
  const versions = [
    { ...version('deleted', null), deleted: true },
    version('malformed', { ...deal, name: false }),
    version('readable', deal),
  ];
  const conflict = conflictOf('deal', id, 3, versions);
  expect(conflict?.versions.map(({ data }) => data?.rev ?? null)).toEqual([null, null, 3]);
  expect(notes).toHaveBeenCalledTimes(1);
  expect(notes.mock.calls[0][0].what).toContain(`${id} (revision 3) version malformed`);
});
