/** Real journal and record storage, copied at a controlled interruption boundary. */
import { expect } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { memRepo, disk, type Disk } from '../adapters/memRepo';
import type { Transaction } from '../../src/ports';

let sequence = 0;

export function recoveryApp(saved = disk()) {
  const clock = { now: () => new Date(Date.UTC(2026, 10, 19, 10, 0, 0, sequence++)).toISOString() };
  const repo = memRepo(clock.now, saved);
  const options = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo, ai: mockAi(options, repo), docs: mockDocuments(options), sheets: csvCodec,
    qaLogs: {
      stamp: async () => ({ ok: false, error: { kind: 'failed', message: 'Not read by this test' } }),
      read: async () => ({ ok: false, error: { kind: 'failed', message: 'Not read by this test' } }),
      save: async () => ({ ok: false, error: { kind: 'failed', message: 'Not saved by this test' } }),
      create: async () => ({ ok: false, error: { kind: 'failed', message: 'Not created by this test' } }),
    },
    fs: {},
    session: mockSession(options), local: new MemoryLocal(), clock,
    ids: { next: (kind) => `${kind}_01HZZZZZZZZZZZZZZZZ${String(sequence++).padStart(7, '0')}` },
  });
  return { store, repo, saved };
}
export type RecoveryApp = ReturnType<typeof recoveryApp>;

export function copyRecoveryDisk(saved: Disk): Disk {
  const copy = disk();
  copy.shared.files = new Map(saved.shared.files);
  copy.local.files = new Map(saved.local.files);
  return copy;
}

export async function recoveryDeal(app: RecoveryApp) {
  await app.store.boot();
  await app.store.dispatch(CreateDeal, { name: 'Recovery fixture', folders: [] });
  const dealId = Object.keys(app.store.get().deals)[0];
  await app.store.loadDeal(dealId, { gaps: false });
  return dealId;
}

/** Holds a genuine repository transaction before its writes; every other call reaches LogRepository unchanged. */
export function holdRecoveryWrite(
  app: RecoveryApp, matches: (transaction: Transaction) => boolean, afterCommit = false,
) {
  const original = app.repo.transaction.bind(app.repo);
  let reached!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { reached = resolve; });
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  app.repo.transaction = async (transaction) => {
    if (matches(transaction)) {
      const result = afterCommit ? await original(transaction) : null;
      reached();
      await barrier;
      if (result) return result;
    }
    return original(transaction);
  };
  return { entered, release: () => { app.repo.transaction = original; release(); } };
}

/** Refuses every matching repository transaction with `message` until the returned restore is called. */
export function failRecoveryWrite(app: RecoveryApp, matches: (transaction: Transaction) => boolean, message: string) {
  const original = app.repo.transaction.bind(app.repo);
  app.repo.transaction = async (transaction) => (matches(transaction)
    ? { ok: false, error: { kind: 'failed', message } }
    : original(transaction));
  return () => { app.repo.transaction = original; };
}

export function operationWrite(transaction: Transaction, command: string, state: string) {
  return transaction.writes.some((write) => write.kind === 'op'
    && (write.data as { command?: string }).command === command
    && (write.data as { state?: string }).state === state);
}

export async function expectReleasedImport(store: Store, key: string, options?: { abandon: true }) {
  expect(await store.releaseImportResult(key, options)).toMatchObject({ ok: true, value: true });
}

/** The next shared change lands but the writer can't read it back until the folder is reachable again. */
export function loseChangeAcknowledgement(shared: Disk['shared']) {
  const append = shared.append.bind(shared);
  const read = shared.read.bind(shared);
  let landed: string | undefined;
  shared.append = (name, text) => {
    append(name, text);
    if (landed || !name.startsWith('changes-')) return;
    landed = name;
    throw new Error('The shared append did not acknowledge the write');
  };
  shared.read = (name) => {
    if (name === landed) throw new Error('The shared change file cannot be read');
    return read(name);
  };
  return () => {
    shared.append = append;
    shared.read = read;
    return landed !== undefined;
  };
}
