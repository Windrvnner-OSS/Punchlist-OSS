// @vitest-environment node
import { expect, it } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import { agreement, license, notice, permit, survivorLoss, terms } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';
import { quotedPlace } from './ownReadsKit';
import { spyChecklistSelection } from './checklistSelectionKit';

it('packs two healthy placed rows without mixing their read credit', async () => {
  const { asks, ownerLines, peerLines, searches } = await runPlacement();
  expect(searches).toBe(1);
  expect(asks).toEqual([{ rows: [terms.id, permit.id], names: [permitSource.name, license.name] }]);
  expect(ownerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines).toMatchObject([{
    result: 'ok', docs: [permitSource.docId], where: [{ docId: permitSource.docId }],
  }]);
  expect(ownerLines[0].why).toBeUndefined();
  expect(peerLines[0].why).toBeUndefined();
});

it('withholds a peer citation when the final own place read disappears at acceptance', async () => {
  let answered = false;
  let confirmations = 0;
  const trace: { ids: readonly string[]; lost: boolean }[] = [];
  const { asks, ownerLines, peerLines, searches } = await runPlacement({
    docs: {
      confirmPresent: async (_deal, ids) => {
        const lost = answered && ids.includes(license.docId) && ++confirmations > 1;
        if (answered) trace.push({ ids, lost });
        return {
          present: ids.filter((id) => !lost || id !== license.docId),
          missing: lost ? [{ docId: license.docId, reason: survivorLoss }] : [],
        };
      },
    },
    reply: () => {
      answered = true;
      return { result: 'ok', where: [quotedPlace(permitSource.docId)] };
    },
  });
  expect(searches).toBe(1);
  expect(asks).toEqual([{ rows: [terms.id, permit.id], names: [permitSource.name, license.name] }]);
  const pair = expect.arrayContaining([license.docId, permitSource.docId]);
  const ownConfirmations = trace.filter(({ ids }) => ids.includes(license.docId));
  expect(ownConfirmations.slice(0, 2)).toEqual([{ ids: pair, lost: false }, { ids: pair, lost: true }]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: survivorLoss }]);
  expect(ownerLines[0].where).toBeUndefined();
  expect(ownerLines[0].finding).toBeUndefined();
  expect(peerLines).toMatchObject([{
    result: 'ok', docs: [permitSource.docId], where: [{ docId: permitSource.docId }],
  }]);
  expect(peerLines[0].why).toBeUndefined();
});

const attachment = { ...agreement, folder: ATTACHED };

async function withRequiredLoss(options: NonNullable<Parameters<typeof runPlacement>[0]>) {
  let selecting = false;
  const restore = spyChecklistSelection((select) => {
    selecting = true;
    try {
      return select();
    } finally {
      selecting = false;
    }
  });
  const records = [...new Set([...(options.owner ?? []), ...(options.peer ?? [])])];
  try {
    return await runPlacement({
      ...options, records,
      docs: {
        ...options.docs,
        records: () => selecting ? records.filter(({ docId }) => docId !== agreement.docId) : records,
        all: () => new Map(records.map((record) => [record.docId, record.docId !== agreement.docId ? record : {
          ...record, readError: 'stand-in (standard): The pages could not be read.',
        }])),
      },
    });
  } finally {
    restore();
  }
}

it('continues narrow required placement after an attached source becomes unreadable', async () => {
  const { asks, searches, ownerLines, peerLines } = await withRequiredLoss({
    owner: [attachment, license], peer: [license],
  });
  expect(searches).toBe(1);
  expect(ownerLines[0]?.why).toBe(notice);
  expect(asks.filter(({ rows }) => rows.includes(terms.id))).toEqual([
    { rows: [terms.id, permit.id], names: [license.name] },
  ]);
  expect(ownerLines).toMatchObject([
    { result: 'ok', docs: [license.docId], where: [{ docId: license.docId }], why: notice },
  ]);
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});
