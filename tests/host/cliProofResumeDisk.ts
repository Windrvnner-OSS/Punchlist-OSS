import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { noted } from '../../src/ports/errorNotes';
import { placesFor } from '../../src/host/platform';
import type { Envelope } from '../../src/domain/model';
import { journalRecords } from '../adapters/journalFixtures';
import { proofWait } from '../cli/proof/program';

const RECOVERABLE = new Set(['EPERM', 'EBUSY']);

async function readWhenQuiescent<T>(label: string, read: () => T): Promise<T> {
  const result = await vi.waitFor(() => {
    try {
      return { value: read() };
    } catch (error) {
      if (!RECOVERABLE.has((error as NodeJS.ErrnoException).code ?? '')) return { error };
      noted(error, label);
      throw error;
    }
  }, proofWait(label));
  if ('error' in result) throw result.error;
  return result.value;
}

type Receipt = Omit<Envelope, 'data'> & { data: { command: string; state: string } };

function evidenceFiles(dir: string, prefix: string, extension: string) {
  return readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(extension));
}

function readReceipts(dir: string) {
  const receipts = evidenceFiles(dir, 'ops-', '.json');
  expect(receipts).toHaveLength(1);
  return journalRecords(readFileSync(path.join(dir, receipts[0]))) as Record<string, Receipt>;
}

export const receiptSnapshot = (home: string) =>
  readWhenQuiescent('reading the host’s private operation journal', () => readReceipts(placesFor(home).localPath));

export async function provePendingPublication(home: string, barrier: string, before: Record<string, Receipt>) {
  const published = path.join(barrier, 'published');
  await vi.waitFor(() => expect(existsSync(published), 'resumed append publishing its ownership').toBe(true),
    proofWait('the resumed append to publish its ownership'));
  const dir = placesFor(home).localPath;
  const { ownership, receipts } = await readWhenQuiescent('reading the paused append’s disk evidence', () => {
    const sidecar = readFileSync(published, 'utf8');
    expect(sidecar).toMatch(/^pending-changes-[\w-]+\.json$/);
    const ownership: { file: string; text: string }[] = JSON.parse(readFileSync(path.join(dir, sidecar), 'utf8'));
    return { ownership, receipts: readReceipts(dir) };
  });
  expect(ownership).toHaveLength(1);
  expect(ownership[0].file).toMatch(/^changes-.+\.jsonl$/);
  expect(JSON.parse(ownership[0].text)).toMatchObject({ proof: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const resumed = Object.entries(receipts).filter(([id]) => !Object.hasOwn(before, id));
  expect(resumed.some(([, { data }]) => data.command === 'RequestDraft' && data.state === 'succeeded')).toBe(true);
}

function completedOnDisk(dir: string) {
  const completed = new Set<string>();
  for (const name of evidenceFiles(dir, 'changes-', '.jsonl')) {
    const lines = readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const { recs } = JSON.parse(line) as {
        recs: { kind: string; id: string; data?: { draft?: { status: string } } }[];
      };
      for (const { kind, id, data } of recs) {
        if (kind === 'question' && ['found', 'none'].includes(data?.draft?.status ?? '')) completed.add(id);
      }
    }
  }
  return [...completed].sort();
}

export async function proveFinishedOnDisk(home: string, ids: Set<string>) {
  const { localPath, sharedPath } = placesFor(home);
  expect(sharedPath).not.toBeNull();
  await readWhenQuiescent('reading closed host data', () => {
    for (const dir of [localPath, sharedPath!]) expect(completedOnDisk(dir)).toEqual([...ids].sort());
    for (const name of evidenceFiles(localPath, 'pending-changes-', '.json')) {
      expect(JSON.parse(readFileSync(path.join(localPath, name), 'utf8'))).toEqual([]);
    }
    const receipts = Object.values(readReceipts(localPath));
    expect(receipts.some(({ data }) => data.command === 'ApplyDraft' && data.state === 'succeeded')).toBe(true);
    expect(receipts.filter(({ data }) => data.command === 'ApplyDraft' && data.state === 'pending')).toEqual([]);
  });
}
