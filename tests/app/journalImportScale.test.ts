import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { ulidIds } from '../../src/adapters/runtime';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { ImportQuestions, UndoLastImport } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { JournalFile } from '../../src/backend/journalFile';
import { LogRepository } from '../../src/backend/logRepository';
import { nodeFolder } from '../../src/backend/nodeFolder';
import type { Envelope, Operation } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { processTimeout } from '../deadlines';

const clock = { now: () => new Date().toISOString() };
const name = 'ops.json';
const rows = portfolioQuestions().slice(0, 2000).map((text, index) => ({
  n: index + 1, text, askedBy: index % 2 ? 'Lender' : 'Buyer counsel',
  received: '', workstream: '', priority: '' as const, response: '', respondedBy: '', responded: '',
  status: '' as const,
}));

function team(dir: string) {
  const local = nodeFolder(path.join(dir, 'local'), []);
  const shared = nodeFolder(path.join(dir, 'shared'), []);
  return {
    local,
    async start() {
      const repo = new LogRepository({ local, shared, label: 'Desk', user: () => 'Analyst', clock: clock.now });
      const opts = { latency: [0, 0] as [number, number] };
      const store = new Store({
        repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), fs: {}, sheets: csvCodec, clock,
        session: mockSession(opts), local: new MemoryLocal(), ids: ulidIds,
      });
      await store.boot();
      return { store, repo, close: async () => {
        store.closing();
        store.dispose();
        await repo.close();
      } };
    },
  };
}

async function seed(app: Awaited<ReturnType<ReturnType<typeof team>['start']>>) {
  const { store } = app;
  resultValue(await store.dispatch(CreateDeal, { name: 'Renewables', folders: [] }));
  const [dealId] = Object.keys(store.get().deals);
  const edit = resultValue(await store.dispatch(EditDeal, { dealId, name: 'Renewables Portfolio' }));
  const undo = resultValue(await store.undo(edit.opId));
  const imported = resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  return { dealId, editedId: edit.opId, undoId: undo.opId, importId: imported.opId };
}

function receipt(index: number, id: string): Envelope {
  const state: Operation['state'] = index % 5 === 0 ? 'interrupted' : 'succeeded';
  const data: Operation = {
    id, state, startedAt: clock.now(), command: 'EditQuestionField', targets: [],
    input: { value: `保証条項 ${'retain the project schedule '.repeat((index % 37) + 1)}` },
    resultRevs: Object.fromEntries(Array.from({ length: index % 23 }, (_, at) => [`q_${at}`, index + 1])),
  };
  return { kind: 'op', schema: 1, rev: index + 1, updatedAt: data.startedAt, data };
}

function varyReceipts(local: ReturnType<typeof nodeFolder>) {
  const open = () => {
    const journal = new JournalFile(local, name, clock.now);
    journal.refresh();
    return journal;
  };
  let journal = open();
  const expected = new Map(journal.entries());
  const ids = Array.from({ length: 80 }, () => ulidIds.next('op'));
  const replace = vi.spyOn(local, 'writeJournalBytes');
  try {
    for (let index = 0; index < 2048; index++) {
      const id = ids[index % ids.length];
      const env = receipt(index, id);
      journal.commit([{ put: { id, env } }]);
      expected.set(id, env);
      if (index % 7 === 0) {
        const deleted = ids[(index + 31) % ids.length];
        journal.commit([{ delete: deleted }]);
        expected.delete(deleted);
      }
      if (index === 1023) {
        journal = open();
      }
    }
    expect(replace.mock.calls.length).toBeGreaterThan(1);
    expect([...open().entries()]).toEqual([...expected]);
  } finally {
    replace.mockRestore();
  }
}

test('real import receipts and Undo links survive multiple compactions and restart at deal scale', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-import-'));
  const workspace = team(dir);
  const first = await workspace.start();
  let restarted: typeof first | undefined;
  try {
    const { dealId, editedId, undoId, importId } = await seed(first);
    const receipt = resultValue(await first.repo.get('op', importId));
    const ids = dealQuestions(first.store.get(), dealId).map(({ id }) => id);
    expect(ids).toHaveLength(rows.length);
    await first.close();
    varyReceipts(workspace.local);
    restarted = await workspace.start();
    const { store, repo } = restarted;
    await store.loadDeal(dealId);
    expect(resultValue(await repo.get('op', importId))).toEqual(receipt);
    expect(resultValue(await repo.get('op', editedId))?.envelope.data).toMatchObject({ undoneBy: undoId });
    expect(await store.undo(editedId)).toMatchObject({ ok: false });
    resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
    expect(dealQuestions(store.get(), dealId).map(({ id }) => id)).toEqual(ids);
    resultValue(await store.dispatch(UndoLastImport, { dealId }));
    expect(dealQuestions(store.get(), dealId)).toEqual([]);
    expect(await store.dispatch(UndoLastImport, { dealId })).toMatchObject({ ok: false });
  } finally {
    await first.close();
    await restarted?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout * 2);
