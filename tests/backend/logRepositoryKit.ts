// @vitest-environment node
import { expect } from 'vitest';
import { Mem as MemoryFolder } from '../adapters/memRepo';
import { Store } from '../../src/app/store';
import { LogRepository } from '../../src/backend/logRepository';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';

/** A folder in memory. Each PC has its own copy of the shared folder; `carry` is the sync client. */
export class Mem extends MemoryFolder {
  refuse = 0;
  reads: string[] = [];

  override size(name: string) {
    const text = this.files.get(name);
    return text == null ? -1 : Buffer.byteLength(text);
  }

  override read(name: string) {
    this.reads.push(name);
    return super.read(name);
  }

  override append(name: string, text: string) {
    if (this.refuse && !--this.refuse) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    super.append(name, text);
  }
}
/** Keep the longer copy on both PCs. A partial delivery can cut the text on arrival. */
export function carry(a: Mem, b: Mem, upTo?: (text: string) => string) {
  for (const [from, to] of [[a, b], [b, a]] as const) {
    for (const [name, incoming] of from.files) {
      const current = to.files.get(name) ?? '';
      if (incoming.length > current.length) to.files.set(name, upTo ? upTo(incoming) : incoming);
    }
  }
}

export function val<T>(result: { ok: boolean; value?: T }): T {
  expect(result.ok).toBe(true);
  return result.value as T;
}

let pcs = 0;

/** Give each PC its own copy of the shared folder, its own clock and a distinct record ID range. */
export function pcAt(label: string, user: string, ahead: number, shared = new Mem(), local = new Mem()) {
  const pcNumber = pcs++ % 10;
  let elapsed = 0;
  let nextId = 0;
  const now = () => new Date(Date.UTC(2026, 10, 10, 12, 0, 0, elapsed++) + ahead).toISOString();
  const options = { latency: [0, 0] as [number, number] };
  function open() {
    const repo = new LogRepository({
      shared, local, label, user: () => user, clock: now, newId: () => label.toLowerCase(),
    });
    const store = new Store({
      repo, ai: mockAi(options), docs: mockDocuments(options), sheets: csvCodec,
      fs: {}, session: mockSession(options), local: new MemoryLocal(), clock: { now },
      ids: { next: (prefix) => `${prefix}_01HZZZZZZZZZZZZZZZ${pcNumber}${String(nextId++).padStart(7, '0')}` },
    });
    return { repo, store };
  }
  return { shared, open, tick: (ms: number) => { elapsed += ms; } };
}

let clockTick = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, clockTick++)).toISOString();

export function pc(label: string, user: string, shared = new Mem(), local = new Mem(), segmentBytes?: number) {
  let nextId = 0;
  const repo = new LogRepository({
    shared, local, label, user: () => user, clock, segmentBytes,
    newId: () => `${label.replace(/\W/g, '').toLowerCase()}${nextId++ || ''}`,
  });
  return { repo, shared, local };
}
