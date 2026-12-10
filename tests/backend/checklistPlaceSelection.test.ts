// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import * as evidenceSelection from '../../src/backend/evidenceSelection';
import { agreement, license, notice, permit, survivorLoss, uploadError, terms } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';
import { quotedPlace } from './ownReadsKit';
import { sentNames } from './reviewKit';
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

async function expectAcceptanceLoss(earlierLoss = false) {
  let answered = false;
  let confirmations = 0;
  const trace: { ids: readonly string[]; lost: boolean }[] = [];
  const place = earlierLoss ? withRequiredLoss : runPlacement;
  const { asks, ownerLines, peerLines, searches } = await place({
    owner: earlierLoss ? [attachment, license] : [license], peer: [permitSource],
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
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: expect.stringContaining(survivorLoss) }]);
  expect(ownerLines[0].why.split(survivorLoss)).toHaveLength(2);
  if (earlierLoss) expect(ownerLines[0].why.split(notice)).toHaveLength(2);
  else expect(ownerLines[0].why).toBe(survivorLoss);
  expect(ownerLines[0].where).toBeUndefined();
  expect(ownerLines[0].finding).toBeUndefined();
  expect(peerLines).toMatchObject([{
    result: 'ok', docs: [permitSource.docId], where: [{ docId: permitSource.docId }],
  }]);
  expect(peerLines[0].why).toBeUndefined();
}

it('withholds a peer citation when the final own place read disappears at acceptance', () => expectAcceptanceLoss());

const attachment = { ...agreement, folder: ATTACHED };
const readError = `stand-in (standard): ${uploadError}`;

async function withRequiredLoss(
  options: NonNullable<Parameters<typeof runPlacement>[0]>, departed?: typeof permitSource,
) {
  let selecting = false;
  let placed = false;
  const restore = spyChecklistSelection((select) => {
    selecting = true;
    try {
      return select();
    } finally {
      selecting = false;
    }
  });
  const records = options.records ?? [...new Set([...(options.owner ?? []), ...(options.peer ?? [])])];

  const losing = () => selecting && (!options.named?.length || placed);
  const survivors = records.filter(({ docId }) => docId !== agreement.docId && docId !== departed?.docId);
  try {
    return await runPlacement({
      ...options, records,
      placed: () => { placed = true; },
      docs: {
        ...options.docs,
        records: () => losing() ? survivors : records,
        goneRecords: () => losing() && departed ? [departed] : [],
        all: () => new Map(records.map((record) => [
          record.docId, !losing() || record.docId !== agreement.docId ? record : { ...record, readError },
        ])),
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

it('writes the zero-survivor required hold before asking the healthy peer', async () => {
  const events: string[] = [];
  const { asks, ownerLines, peerLines } = await withRequiredLoss({
    owner: [attachment], peer: [license], events,
  });
  expect(events.slice(0, 2)).toEqual(['write terms unsettled', 'ask permit']);
  expect(asks).toEqual([{ rows: [permit.id], names: [license.name] }]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: notice }]);
  expect(ownerLines[0].where).toBeUndefined();
  expect(ownerLines[0].finding).toBeUndefined();
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});

it('holds a wide required placement after selection loss', async () => {
  const { asks, ownerLines } = await withRequiredLoss({
    owner: [attachment, license, permitSource], peer: [license], width: 1,
  });
  expect(asks.filter(({ rows }) => rows.includes(terms.id))).toEqual([]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: notice }]);
});

it('holds an unrouted narrow placement when only a named arrival is lost', async () => {
  const { asks, searches, ownerLines, peerLines } = await withRequiredLoss({
    owner: [license], peer: [license], width: 1, named: [agreement.docId], records: [agreement, license],
    reply: (_tag, call) => sentNames(call).includes(agreement.name)
      ? { result: 'more', need: 'The executed agreement' }
      : { result: 'ok', where: [quotedPlace(license.docId)] },
  });
  expect(searches).toBe(1);
  expect(asks).toEqual([
    { rows: [terms.id], names: [agreement.name] },
    { rows: [permit.id], names: [license.name] },
  ]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', why: notice }]);
  expect(ownerLines[0].docs).not.toContain(license.docId);
  expect(ownerLines[0].where).toBeUndefined();
  expect(ownerLines[0].finding).toBeUndefined();
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});

it('withholds at acceptance after an earlier required selection loss', () => expectAcceptanceLoss(true));

it('holds a selection with a departed named arrival and a separate unreadable attachment', async () => {
  const { asks, searches, ownerLines, peerLines } = await withRequiredLoss({
    owner: [attachment, license], peer: [license], width: 1, named: [permitSource.docId],
    records: [attachment, license, permitSource],
    reply: (_tag, call) => sentNames(call).includes(permitSource.name)
      ? { result: 'more', need: 'The executed agreement' }
      : { result: 'ok', where: [quotedPlace(license.docId)] },
  }, permitSource);
  expect(searches).toBe(1);
  expect(asks).toEqual([
    { rows: [terms.id], names: [permitSource.name] },
    { rows: [permit.id], names: [license.name] },
  ]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', why: expect.stringContaining(notice) }]);
  expect(ownerLines[0].docs).not.toContain(license.docId);
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId] }]);
  expect(peerLines[0].why).toBeUndefined();
});


async function withCandidateLoss(
  options: NonNullable<Parameters<typeof runPlacement>[0]>, unknown = false,
) {
  const records = [...new Set([...(options.owner ?? []), ...(options.peer ?? [])])];
  const survivors = records.filter(({ docId }) => docId !== agreement.docId);
  let placed = false;
  let selecting = false;
  const select = evidenceSelection.selectEvidence;
  const spy = vi.spyOn(evidenceSelection, 'selectEvidence').mockImplementation((docs, dealId, ids, room) => {
    selecting = placed && [...ids.explicit, ...ids.candidates].includes(agreement.docId);
    try {
      return select(docs, dealId, ids, room);
    } finally {
      selecting = false;
    }
  });
  try {
    return await runPlacement({
      ...options, records,
      placed: () => { placed = true; },
      docs: {
        records: () => selecting ? survivors : records,
        all: () => new Map((selecting && unknown ? survivors : records).map((record) =>
          [record.docId, selecting && record.docId === agreement.docId ? { ...record, readError } : record])),
      },
    });
  } finally {
    spy.mockRestore();
  }
}

it('flags a narrow candidate loss while settling on surviving own evidence', async () => {
  const { asks, ownerLines, peerLines } = await withCandidateLoss({
    owner: [agreement, license], peer: [license],
  });
  expect(asks).toEqual([{ rows: [terms.id, permit.id], names: [license.name] }]);
  expect(ownerLines).toMatchObject([
    { result: 'ok', docs: [license.docId], where: [{ docId: license.docId }], why: notice },
  ]);
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});

// Depends on PH1a's narrow survivor policy to exclude the empty owner from the peer's ask.
it('flags a zero-survivor candidate loss without borrowing the peer request', async () => {
  const { asks, ownerLines, peerLines } = await withCandidateLoss({ owner: [agreement], peer: [license] });
  expect(asks).toEqual([{ rows: [permit.id], names: [license.name] }]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: expect.stringContaining(notice) }]);
  expect(ownerLines[0].why.split(notice)).toHaveLength(2);
  expect(ownerLines[0].where).toBeUndefined();
  expect(ownerLines[0].finding).toBeUndefined();
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});

it('flags a wide candidate loss without changing the ordered chunks', async () => {
  const { asks, ownerLines, peerLines } = await withCandidateLoss({
    owner: [agreement, license, permitSource], peer: [license], width: 1,
    reply: (tag, call) => {
      if (tag === permit.id) return { result: 'ok', where: [quotedPlace(license.docId)] };
      if (sentNames(call).includes(license.name)) return { result: 'more', need: 'The permit conditions' };
      return { result: 'ok', where: [quotedPlace(permitSource.docId)] };
    },
  });
  expect(asks.filter(({ rows }) => rows.includes(terms.id))).toEqual([
    { rows: [terms.id], names: [license.name] },
    { rows: [terms.id], names: [permitSource.name] },
  ]);
  expect(ownerLines).toMatchObject([{
    result: 'ok', docs: [license.docId, permitSource.docId], where: [{ docId: permitSource.docId }], why: notice,
  }]);
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});

it('flags an unknown candidate ID as unavailable without crediting it', async () => {
  const { asks, ownerLines, peerLines } = await withCandidateLoss({
    owner: [agreement, license], peer: [license],
  }, true);
  expect(asks).toEqual([{ rows: [terms.id, permit.id], names: [license.name] }]);
  expect(ownerLines).toMatchObject([{
    result: 'ok', docs: [license.docId], where: [{ docId: license.docId }],
    why: `${agreement.docId} left this PC's copy or is not available here.`,
  }]);
  expect(peerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines[0].why).toBeUndefined();
});
