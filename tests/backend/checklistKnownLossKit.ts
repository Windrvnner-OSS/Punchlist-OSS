import { vi } from 'vitest';
import * as selection from '../../src/backend/comparisonEvidence';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { docsHash, type RoundDef } from '../../src/backend/rounds';
import { doc, itemsIn, Mem, sentNames, setup } from './reviewKit';

export const terms = { id: 'terms', text: 'Confirm the agreement terms' };
export const permit = { id: 'permit', text: 'Confirm the permit terms' };
export const agreement = doc(1, 'Agreement.pdf');
export const license = doc(2, 'Permit.pdf');

export function seedNamedWork(
  shared: Mem, docList = [agreement.docId, license.docId], empty = false, named = [agreement.docId],
) {
  const plan: RoundDef = {
    id: 'r_peer', by: 'peer', kind: 'quick', docs: docsHash(docList), docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: [
      { key: 'item:terms', text: terms.text, stage: 'glance', reason: 'new', also: named },
      { key: 'item:permit', text: permit.text, stage: 'glance', reason: 'new' },
    ],
  };
  const looked = {
    round: plan.id,
    items: [terms, permit].map(({ id }) => ({
      item: id, result: empty && id === terms.id ? 'held' : 'finding', same: false,
      docs: empty && id === terms.id ? [] : [license.docId],
    })),
  };
  for (const [index, entry] of [{ plan }, { looked }].entries()) {
    shared.append('checks-peer-d1.jsonl', JSON.stringify({
      v: 1, at: '2026-11-12T09:00:00.000Z', pc: 'peer', n: index + 1, ...entry,
    }) + '\n');
  }
}

export const uploadError = 'The pages could not be read.';
export const notice = `Agreement.pdf: stand-in (standard): ${uploadError}`;

type LossStage = 'upload' | 'selection' | 'empty' | 'departure';
const departed = doc(3, 'Schedule.pdf');

function checklistWriteEvents(shared: Mem) {
  const events: string[] = [];
  const append = shared.append.bind(shared);
  shared.append = (name, text) => {
    append(name, text);
    if (!name.startsWith('checks-')) return;
    const { item, result } = JSON.parse(text);
    if (item && result) events.push(`write ${item} ${result}`);
  };
  return events;
}

export function knownLossWork(stage: LossStage = 'upload', onSearch?: () => void) {
  const shared = new Mem();
  const records = stage === 'departure' ? [agreement, license, departed] : [agreement, license];
  const named = stage === 'departure' ? [agreement.docId, departed.docId] : [agreement.docId];
  seedNamedWork(shared, records.map(({ docId }) => docId), stage === 'empty', named);
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const selectionLoss = stage === 'upload' ? undefined :
    vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
      selecting = true;
      try {
        return select(...args);
      } finally {
        selecting = false;
      }
    });
  const docs = stage === 'upload' ? undefined : withEvidenceDocs({
    records: () => selecting ? [license] : records,
    all: () => new Map(records.map((record) => [record.docId,
      record === agreement ? { ...agreement, readError: uploadError } : record])),
    onDeal: () => (record) => !selecting || record !== departed,
    attachedRoom: () => 'Attachments',
    wanted: async (_deal, ids) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  const events = checklistWriteEvents(shared);
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    events.push(`ask ${rows.map(({ tag }) => tag).join(',')} ${sentNames(call).join(',')}`);
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: records }, {
    ...(docs ? { docs } : {}),
    agent: (call) => {
      if (call.prompt.includes('This is turn 1 of')) {
        events.push('search terms');
        onSearch?.();
        return { tool: 'find', query: 'signed agreement' };
      }
      return { items: [{ id: terms.id, result: 'gap', need: 'Signed agreement' }] };
    },
    shared, width: 3, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (input.name.endsWith(agreement.name)) {
      throw Object.assign(new Error(uploadError), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
  return { ...check, shared, events, restoreSelection: () => selectionLoss?.mockRestore() };
}
