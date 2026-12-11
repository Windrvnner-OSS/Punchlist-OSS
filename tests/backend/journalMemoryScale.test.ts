import { expect, test } from 'vitest';
import { JournalFile } from '../../src/backend/journalFile';
import { Mem } from '../adapters/memRepo';

test('2,000 operations read only new journal data between commits in memory', () => {
  const folder = new Mem();
  const clock = () => '2026-01-01T00:00:00Z';
  const name = 'ops.json';
  const journal = new JournalFile(folder, name, clock);
  const read = folder.readJournalBytes.bind(folder);
  const startsWith = String.prototype.startsWith;
  let prefixChecked = 0;
  let bytesRead = 0;
  folder.readJournalBytes = (...args) => {
    // Count prefix comparison even when the adapter returns only a suffix to the frame scanner.
    String.prototype.startsWith = function (prefix, position) {
      prefixChecked += prefix.length;
      return startsWith.call(this, prefix, position);
    };
    try {
      const value = read(...args);
      if ('bytes' in value) bytesRead += value.bytes.length;
      return value;
    } finally {
      String.prototype.startsWith = startsWith;
    }
  };
  for (let index = 0; index < 2_000; index++) {
    const id = String(index).padStart(4, '0');
    const env = { schema: 1, kind: 'op', rev: 1, updatedAt: clock(), data: { state: 'succeeded', text: '雪' } };
    journal.commit([{ put: { id, env } }]);
  }
  const persisted = Buffer.byteLength(folder.read(name) ?? '');
  expect(bytesRead).toBe(persisted);
  expect(prefixChecked).toBeLessThanOrEqual(persisted);
  const restarted = new JournalFile(folder, name, clock);
  restarted.refresh();
  expect([...restarted.entries()]).toHaveLength(2_000);
});
