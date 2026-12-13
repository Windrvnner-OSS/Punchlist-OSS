import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import { optionalChecklistRead } from '../../src/backend/checklistReadPolicy';
import { recordLiveLoss, type SourceLossLedger } from '../../src/backend/checklistLosses';
import { checklistRun } from '../../src/backend/checklistRunState';
import { MissingSourceRead } from '../../src/backend/presence';
import { confirmPrepared, sourceKey, type ConfirmPresent, type MissingSource } from '../../src/backend/presentSources';
import { heldChecklistSources } from '../../src/backend/evidenceAvailability';
import { modelDocumentListing } from '../../src/backend/modelDocumentListing';
import { modelSourceLoading } from '../../src/backend/modelSourceLoading';
import { close } from '../e2e/awayKit';
import { keepLines, pc } from './docsKit';
import { roomAtScale } from './presenceRoom';

vi.setConfig(processDeadlines('hookTimeout'));

it('carries a closed folder and a separately missing file from store preparation to the checklist hold', async () => {
  const names = ['Legal D/Agreement.pdf', 'Permit.pdf', 'Survivor.pdf'];
  const { root, room, records } = roomAtScale(names, names.length);
  const { docs, keeper } = pc(root, 'office');
  const { load } = modelSourceLoading({ docs, keeper }, () => {});
  const send = modelDocumentListing({
    load, records: docs.records, confirm: docs.confirmPresent, describe: () => {}, missing: () => {},
    path: () => (rec) => rec.name, shut: () => new Map(), annotations: async () => [],
    pipeline: 'A', kinds: () => ({ pairs: new Map(), against: new Map(), candidates: new Map() }),
  });
  const reopen = close();
  try {
    fs.unlinkSync(path.join(room, 'Permit.pdf'));
    const selected = records.map((rec) => ({ dealId: 'd1', rec }));
    const { preparation, got, files, listing } =
      await send(selected, false, { listed: 0, halvings: 0 }, () => ({ path: '' }), 'standard');
    expect(got.map(({ rec }) => rec.name)).toEqual(['Survivor.pdf']);
    expect(heldChecklistSources([{ id: 'required' }], selected, got, preparation, true)?.get('required'))
      .toMatchObject({
        away: true,
        why: 'The folder Legal D could not be opened on this PC. '
          + "Permit.pdf left this PC's copy or is not available here.",
      });
    const item = { id: 'optional', text: 'Check the surviving evidence' };
    const losses: SourceLossLedger = new Map();
    const reply = await dispatchChecklistRows({
      items: [item], planned: new Map([[item.id, new Set(records.map(({ docId }) => docId))]]),
      preparation, ledger: losses, using: got, attempt: optionalChecklistRead.attempt,
      ask: async () => {
        const request = await confirmPrepared({ preparation, files, prompt: listing }, docs.confirmPresent, () => {});
        expect(request.files).toHaveLength(1);
        return new Map([[item.id, { kind: 'none', need: 'More evidence' }]]);
      },
    });
    expect(reply?.get(item.id)?.kind).toBe('none');
    expect(losses.get(sourceKey('d1', records[0].docId))).toEqual([
      { kind: 'live', reason: 'The folder Legal D could not be opened on this PC.' },
    ]);
  } finally {
    reopen();
  }
});

it('reads a folder that reopens later in the same checklist run', async () => {
  const { root, records } = roomAtScale(['Legal D/Agreement.pdf'], 1);
  const { docs, keeper } = pc(root, 'office');
  const { load } = modelSourceLoading({ docs, keeper }, () => {});
  const [record] = records;
  const losses: SourceLossLedger = new Map();
  await checklistRun.run({ losses, keep: () => {} }, async () => {
    const reopen = close();
    try {
      const missing: MissingSource = ({ rec }, reason) => recordLiveLoss(losses, sourceKey('d1', rec.docId), reason);
      expect(await load('d1', [record], 'standard', 'model', missing)).toEqual({});
      expect(losses.get(sourceKey('d1', record.docId))).toEqual([
        { kind: 'live', reason: 'The folder Legal D could not be opened on this PC.' },
      ]);
    } finally {
      reopen();
    }
    expect(await load('d1', [record], 'standard')).toHaveProperty(record.docId, expect.any(String));
  });
});

it('reports a source that disappears during the store read without treating it as an upload refusal', async () => {
  const { root, records } = roomAtScale(['Agreement.pdf'], 1);
  const { keeper } = pc(root, 'office');
  const [record] = records;
  const { docId, name } = record;
  const { load } = modelSourceLoading({
    keeper,
    docs: {
      wanted: async () => [{
        docId, name,
        read: () => { throw new MissingSourceRead(name); },
      }],
    },
  }, () => {});
  const misses: string[] = [];
  const losses: SourceLossLedger = new Map();
  await checklistRun.run({ losses, keep: () => {} }, async () => {
    expect(await load('d1', [record], 'standard', 'model', (_source, reason) => misses.push(reason))).toEqual({});
    expect(misses).toEqual(["Agreement.pdf left this PC's copy or is not available here."]);
    expect(losses.size).toBe(0);
  });
});

it('does not let a removed copy hide the closure of the retained folder', async () => {
  const { root, room, records } = roomAtScale(['Legal D/Agreement.pdf'], 1);
  const [record] = records;
  const removed = path.join(root, 'removed');
  fs.mkdirSync(removed);
  fs.copyFileSync(path.join(room, record.rel), path.join(removed, record.name));
  keepLines(root, [record, { ...record, folder: removed, rel: record.name }]);
  const { docs } = pc(root, 'office', undefined, { folders: [room, removed], foldersNow: () => [room] });
  const reopen = close();
  try {
    expect(await docs.confirmPresent('d1', [record.docId])).toEqual({
      present: [],
      missing: [{ docId: record.docId, reason: 'The folder Legal D could not be opened on this PC.' }],
    });
  } finally {
    reopen();
  }
});

it('keeps the omission when annotations could not be read but the folder reopened before dispatch', async () => {
  const names = ['Legal D/Agreement.docx', 'Permit.pdf'];
  const { records } = roomAtScale(names, names.length);
  const [original, survivor] = records;
  const annotated = { ...original, comments: 1 };
  let closed = true;
  const confirm: ConfirmPresent = async (_dealId, ids) => ({
    present: ids.filter((id) => !closed || id !== annotated.docId),
    missing: closed && ids.includes(annotated.docId)
      ? [{ docId: annotated.docId, reason: 'The folder Legal D could not be opened on this PC.' }]
      : [],
  });
  const send = modelDocumentListing({
    load: async () => ({ [annotated.docId]: 'agreement-file', [survivor.docId]: 'permit-file' }),
    records: () => [annotated, survivor], confirm, describe: () => {}, missing: () => {},
    path: () => (rec) => rec.name, shut: () => new Map(), annotations: async () => [],
    pipeline: 'A', kinds: () => ({ pairs: new Map(), against: new Map(), candidates: new Map() }),
  });
  const selected = [annotated, survivor].map((rec) => ({ dealId: 'd1', rec }));
  const share = { listed: 0, halvings: 0 };
  const { preparation, files, listing } = await send(selected, false, share, () => ({ path: '' }), 'standard');
  closed = false;
  const request = await confirmPrepared({ preparation, files, prompt: listing }, confirm, () => {});
  expect(request.files).toEqual(['permit-file']);
  expect(preparation.missing.get(sourceKey('d1', annotated.docId)))
    .toBe('The folder Legal D could not be opened on this PC.');
});
