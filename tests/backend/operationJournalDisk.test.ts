import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test, TestRunner, vi } from 'vitest';
import { Journal } from '../../src/backend/operationJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { resultValue } from '../../src/domain/result';
import { dealQuestionRows } from '../fixtures/dealQuestionRows';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';

const at = () => '2026-12-01T00:00:00.000Z';

function journal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-journal-'));
  onTestFinished(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { file: path.join(dir, 'ops.json'), first: new Journal(nodeFolder(dir), at),
    second: new Journal(nodeFolder(dir), at) };
}

test('portfolio reads reuse unchanged receipts and see another writer’s append', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(60_000);
  const { file, first, second } = journal();
  const writes = dealQuestionRows(2000).map(({ number, text }) => ({
    kind: 'op' as const, id: `draft-${number}`, expectedRev: null,
    data: { text, state: 'pending' },
  }));
  expect(resultValue(await first.transaction({ writes }))).toHaveProperty('draft-2000', 1);
  const id = 'draft-2000';
  expect(resultValue(await second.get(id))?.rev).toBe(1);
  const reads = vi.spyOn(fs, 'readSync');
  const baselineSize = fs.statSync(file).size;
  try {
    for (let count = 0; count < 120; count++) expect(resultValue(await second.get(id))?.rev).toBe(1);
    expect(reads).not.toHaveBeenCalled();
    const changed = { ...writes.at(-1)!, expectedRev: 1 };
    expect(resultValue(await first.transaction({ writes: [changed] }))).toEqual({ [id]: 2 });
    expect(resultValue(await second.get(id))?.rev).toBe(2);
    const appended = fs.statSync(file).size - baselineSize;
    expect(reads.mock.results.map(({ value }) => value)).toEqual([appended, appended]);
    const refused = await second.transaction({ writes: [changed] });
    expect(refused).toMatchObject({ ok: false, error: { kind: 'conflict', expected: 1, actual: 2 } });
  } finally {
    reads.mockRestore();
  }
}, processTimeout);

test.each(['ENOSPC', 'EIO'])('keeps an append refusal as a Result cause (%s)', async (code) => {
  const { file, first, second } = journal();
  const write = { kind: 'op' as const, id: 'draft-37', data: { state: 'pending' }, expectedRev: null };
  expect(resultValue(await first.transaction({ writes: [write] }))).toEqual({ [write.id]: 1 });
  const diagnostic = 'The journal volume refused the receipt frame';
  const append = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
    throw Object.assign(new Error(diagnostic), { code });
  });
  const next = { ...write, expectedRev: 1, data: { state: 'succeeded' } };
  try {
    expect(await first.transaction({ writes: [next] })).toMatchObject({
      ok: false,
      error: { kind: code === 'ENOSPC' ? 'storageFull' : 'failed', cause: diagnostic },
    });
  } finally {
    append.mockRestore();
  }
  expect(resultValue(await second.get(write.id))?.envelope.data).toEqual(write.data);
  const restarted = new Journal(nodeFolder(path.dirname(file)), at);
  expect(resultValue(await restarted.get(write.id))?.rev).toBe(1);
  expect(resultValue(await first.transaction({ writes: [next] }))).toEqual({ [write.id]: 2 });
  expect(resultValue(await restarted.get(write.id))?.envelope.data).toEqual(next.data);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
