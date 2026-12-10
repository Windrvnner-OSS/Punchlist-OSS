import { vi } from 'vitest';
import { tooLong } from '../../src/backend/limits';
import * as selection from '../../src/backend/comparisonEvidence';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { docsHash, type RoundDef } from '../../src/backend/rounds';
import { agentReads, doc, itemsIn, Mem, sentNames, setup } from './reviewKit';

export const terms = { id: 'terms', text: 'Confirm the agreement terms' };
export const permit = { id: 'permit', text: 'Confirm the permit terms' };
export const agreement = doc(1, 'Agreement.pdf');
export const license = doc(2, 'Permit.pdf');

export function seedNamedWork(
  shared: Mem, docList = [agreement.docId, license.docId], empty = false, named = [agreement.docId],
  ownerLook = [license.docId],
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
      docs: id === terms.id ? (empty ? [] : ownerLook) : [license.docId],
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

export const oversizedNotice = 'stand-in (standard): Agreement.pdf: too long to send: Provider file limit';
export const oversizedRefusal = () =>
  Object.assign(tooLong('Provider file limit'), { provider: 'stand-in', model: 'standard' });

type LossStage = 'upload' | 'selection' | 'empty' | 'departure' | 'oversized';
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

export const survivorLoss = 'Permit.pdf: The copy left this PC.';
function knownLossDocuments(stage: LossStage, records: ReturnType<typeof doc>[], lostSurvivor: () => boolean) {
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const selectionLoss = stage === 'upload' || stage === 'oversized' ? undefined :
    vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
      selecting = true;
      try {
        return select(...args);
      } finally {
        selecting = false;
      }
    });
  const docs = withEvidenceDocs({
    records: () => selecting ? [license] : records,
    all: () => new Map(records.map((record) => [record.docId,
      record === agreement ? { ...agreement, readError: uploadError } : record])),
    onDeal: () => (record) => !selecting || record !== departed,
    confirmPresent: async (_deal: string, ids: readonly string[]) => {
      const present = ids.filter((id) => id !== license.docId || !lostSurvivor());
      const missing = ids.filter((id) => !present.includes(id)).map((docId) => ({ docId, reason: survivorLoss }));
      return { present, missing };
    },
    attachedRoom: () => 'Attachments',
    wanted: async (_deal, ids) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  return { docs, restoreSelection: () => selectionLoss?.mockRestore() };
}

export function knownLossWork(
  stage: LossStage = 'upload', onSearch?: () => void, replacement?: ReturnType<typeof doc>, loseSurvivor = false,
) {
  const shared = new Mem();
  const records = stage === 'departure' ? [agreement, license, departed] : [agreement, license];
  if (replacement) records.push(replacement);
  const named = stage === 'departure' ? [agreement.docId, departed.docId] : [agreement.docId];
  if (loseSurvivor) named.push(license.docId);
  seedNamedWork(shared, records.map(({ docId }) => docId), stage === 'empty', named);
  let searching = false;
  const { docs, restoreSelection } = knownLossDocuments(stage, records, () => searching && loseSurvivor);
  const events = checklistWriteEvents(shared);
  const recover = replacement && agentReads({ d1: [replacement] });
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const names = sentNames(call);
    events.push(`ask ${rows.map(({ tag }) => tag).join(',')} ${names.join(',')}`);
    if (stage === 'oversized' && call.model === 'standard' && names.includes(agreement.name)) {
      throw oversizedRefusal();
    }
    const source = replacement && names.includes(replacement.name) ? replacement : license;
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(source.docId)] })) };
  }, { d1: records }, {
    docs,
    agent: (call) => {
      if (call.prompt.includes('This is turn 1 of')) {
        searching = true;
        events.push('search terms');
        onSearch?.();
        if (!recover) return { tool: 'find', query: 'signed agreement' };
      }
      if (recover) return recover(call);
      return { items: [{ id: terms.id, result: 'gap', need: 'Signed agreement' }] };
    },
    shared, width: 3, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (stage !== 'oversized' && input.name.endsWith(agreement.name)) {
      throw Object.assign(new Error(uploadError), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
  return { ...check, shared, events, restoreSelection };
}
