// @vitest-environment node
import { expect, it } from 'vitest';
import { ask, deal, doc, sentNames, setup, val } from './reviewKit';

it('describes site leases when a question reads them and keeps other legal documents eligible up front', async () => {
  const leases = [
    '02_Site_Lease_Parcel_7.pdf', 'Site Lease Agreements/Parcel 4.pdf', 'Executed Site Leases/Parcel 6.pdf',
    'Site Lease v2 (Executed).pdf', 'Ground lease (form).pdf', 'Form of Ground Lease.pdf',
  ].map((rel, index) => doc(index + 3, rel.split('/').at(-1)!, { rel }));
  const credit = doc(1, 'Credit Agreement.pdf', { summary: 'Senior lending terms.' });
  const notice = doc(2, 'Ground Lease Termination Notice.pdf', {
    rel: 'Site Lease Agreements/Ground Lease Termination Notice.pdf',
  });
  const records = [credit, notice, ...leases];
  let read = [credit.docId];
  const s = setup(() => ({ text: 'The documents state the terms.', sources: [] }), { d1: records }, {
    describes: true,
    coreFor: () => records.map((record) => record.docId),
    pick: () => ({ read }),
  });
  await deal(s.repo);
  val(await s.ai.answer(ask('What are the senior lending terms?')));
  await s.ai.described('d1');
  expect(s.describeCalls.flatMap(sentNames)).toEqual([notice.name]);

  read = leases.map((lease) => lease.docId);
  val(await s.ai.answer(ask('What are the site lease terms?')));
  await s.ai.described('d1');
  expect(s.describeCalls.slice(1).flatMap(sentNames).sort()).toEqual(leases.map((lease) => lease.name).sort());
});
