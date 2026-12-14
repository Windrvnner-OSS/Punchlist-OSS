// @vitest-environment node
import { expect, it, onTestFinished } from 'vitest';
import { citeFinding, raiseFinding } from '../../src/backend/reportsKit';
import { fail, ok } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const denied = () => fail({ kind: 'failed', message: 'Share unavailable' });
const issue = { title: 'T', workstream: 'Legal', body: [], sources: [] } as never;

function noteErrors(): ErrorNote[] {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  onTestFinished(() => installErrorNotes(undefined));
  return notes;
}

// No error is thrown away: a finding write that fails returns false for its caller and keeps the store's error text.
it('notes the store error when raising a finding fails', async () => {
  const notes = noteErrors();
  const repo = { transaction: async () => denied() } as never;
  expect(await raiseFinding({ repo, clock: () => 'now' }, 'deal', 'f1', issue)).toBe(false);
  expect(notes.map((note) => note.text).join('\n')).toContain('Share unavailable');
});

it('notes the store error when reading a finding to cite fails', async () => {
  const notes = noteErrors();
  const repo = { get: async () => denied() } as never;
  expect(await citeFinding({ repo, clock: () => 'now' }, 'f1', [])).toBe(false);
  expect(notes.map((note) => note.text).join('\n')).toContain('Share unavailable');
});

it('notes the store error when writing a cited finding fails', async () => {
  const notes = noteErrors();
  const stored = { rev: 1, envelope: { data: { sources: [] } } };
  const repo = { get: async () => ok(stored), transaction: async () => denied() } as never;
  const source = { dealId: 'deal', docId: 'd', loc: 'p. 1', quote: 'q' } as never;
  expect(await citeFinding({ repo, clock: () => 'now' }, 'f1', [source])).toBe(false);
  expect(notes.map((note) => note.text).join('\n')).toContain('Share unavailable');
});
