// @vitest-environment node
import { expect, it } from 'vitest';
import { ask, deal, doc, sentNames, setup, val } from './reviewKit';
import { ROOM } from './fixtures/familyRooms/room';

it('describes site leases when a question reads them and keeps other legal documents eligible up front', async () => {
  const leases = [
    '02_Site_Lease_Parcel_7.pdf', 'Site Lease Agreements/Parcel 4.pdf', 'Executed Site Leases/Parcel 6.pdf',
    'Site Lease v2 (Executed).pdf', 'Ground lease (form).pdf', 'Form of Ground Lease.pdf',
    'Site Lease (Signed).pdf', '04 Real Estate/Leases/Lease Agreement - Parcel 001.pdf',
    'Site Lease Agreements/Lease Agreement.pdf', 'Ground Lease - Executed Version.pdf',
    'Signed - Ground Lease.pdf', 'Ground Lease (final, signed).pdf', 'Ground Lease (Final, executed copy).pdf',
  ].map((rel, index) => doc(index + 3, rel.split('/').at(-1)!, { rel }));
  const credit = doc(1, 'Credit Agreement.pdf', { summary: 'Senior lending terms.' });
  const notice = doc(2, 'Ground Lease Termination Notice.pdf', {
    rel: 'Site Lease Agreements/Ground Lease Termination Notice.pdf',
  });
  const parcelNotice = doc(20, 'Site Lease for Parcel 7 - Termination Notice.pdf');
  const folderNotice = doc(21, 'Termination Notice.pdf', { rel: 'Site Lease Agreements/Termination Notice.pdf' });
  const signedNotice = doc(22, 'Ground Lease (Signed Termination Notice).pdf');
  const notices = [notice, parcelNotice, folderNotice, signedNotice];
  const records = [credit, ...notices, ...leases];
  let read = [credit.docId];
  const s = setup(() => ({ text: 'The documents state the terms.', sources: [] }), { d1: records }, {
    describes: true,
    coreFor: () => records.map((record) => record.docId),
    pick: () => ({ read }),
  });
  await deal(s.repo);
  val(await s.ai.answer(ask('What are the senior lending terms?')));
  await s.ai.described('d1');
  expect(s.describeCalls.flatMap(sentNames).sort()).toEqual(notices.map((record) => record.name).sort());

  for (const lease of leases) {
    read = [lease.docId];
    val(await s.ai.answer(ask(`What are the lease terms in ${lease.name}?`)));
    await s.ai.described('d1');
  }
  const describedOnRead = s.describeCalls.slice(notices.length).flatMap(sentNames);
  expect(describedOnRead.sort()).toEqual(leases.map((lease) => lease.name).sort());
});

it('defers parcel leases selected as core in the data room fixture', async () => {
  const records = ROOM.map((rel, index) => doc(index + 1, rel.split('/').at(-1)!, { rel }));
  const credit = records.find((record) => record.name === 'Credit Agreement (conformed).pdf')!;
  const s = setup(() => ({ text: 'The credit agreement sets the terms.', sources: [] }), { d1: records }, {
    describes: true,
    pick: () => ({ read: [credit.docId] }),
  });
  await deal(s.repo);
  val(await s.ai.answer(ask('What are the senior lending terms?')));
  await s.ai.described('d1');
  const described = s.describeCalls.flatMap(sentNames);
  expect(described).toContain(credit.name);
  expect(described.some((name) => name.startsWith('Lease Agreement - Parcel'))).toBe(false);
});
