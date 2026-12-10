import { randomUUID } from 'node:crypto';
import { publishedName, readSealedSave, sealSave, sealedPayload } from '../../src/backend/sealedSave';
import type { Mem } from '../adapters/memRepo';

export function plantChecks(shared: Pick<Mem, 'publishExclusiveBytes'>, input: string, dealId = 'd1') {
  for (const text of input.trim().split('\n').filter(Boolean)) {
    const { n = 0 } = JSON.parse(text);
    const save = sealSave('check', dealId, randomUUID(), [n], Buffer.from(text));
    shared.publishExclusiveBytes(publishedName(save), save.bytes);
  }
}

type CheckFolder = { list(): string[]; readPublishedBytes(name: string): Uint8Array | null };

export function checkLines(shared: CheckFolder, dealId = 'd1') {
  return shared.list().filter((name) => name.startsWith('check.') && name.endsWith('.sealed'))
    .map((name) => readSealedSave(shared.readPublishedBytes(name)!))
    .filter((save) => save.scope === dealId)
    .sort((first, second) => first.events[0].order - second.events[0].order
      || first.events[0].id.localeCompare(second.events[0].id))
    .map((save) => JSON.parse(sealedPayload(save).toString('utf8')));
}

/** Replace the team's test fixture before opening a fresh reader, never edit a live reader's history. */
export function replaceCheckFixtures(shared: Mem, change: (row: ReturnType<typeof JSON.parse>) => void) {
  const rows = checkLines(shared);
  for (const name of shared.list()) if (name.startsWith('check.')) shared.removeDurable(name);
  for (const row of rows) change(row);
  plantChecks(shared, rows.map((row) => JSON.stringify(row)).join('\n'));
}
