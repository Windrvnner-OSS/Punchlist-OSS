import type { Envelope } from '../../src/domain/model';
import { encodeJournalFrame, scanJournalFrames } from '../../src/backend/journalFrames';

export function journalRecords(bytes: Uint8Array | null): Record<string, Envelope> {
  const records = new Map<string, Envelope>();
  if (bytes) {
    for (const { mutations } of scanJournalFrames(bytes).frames) {
      for (const mutation of mutations) {
        if ('put' in mutation) {
          records.set(mutation.put.id, mutation.put.env);
        } else {
          records.delete(mutation.delete);
        }
      }
    }
  }
  return Object.fromEntries(records);
}

export function journalSeed(records: Record<string, Envelope>): string {
  return Object.entries(records).map(([id, env]) => encodeJournalFrame([{ put: { id, env } }])).join('');
}

export function trackJournalAppends(folder: Pick<import('../../src/backend/folder').Folder, 'append'>) {
  const append = folder.append.bind(folder);
  let count = 0;
  folder.append = (name, text) => {
    if (name === 'ops.json') {
      count++;
    }
    append(name, text);
  };
  return () => count;
}
