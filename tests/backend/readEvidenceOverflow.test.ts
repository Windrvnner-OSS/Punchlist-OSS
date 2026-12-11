// @vitest-environment node
import { expect, it } from 'vitest';
import { readWithEvidence } from '../../src/backend/readEvidence';
import { ok } from '../../src/domain/result';
import { withEvidenceDocs } from './evidenceDocsKit';
import { doc } from './reviewKit';

it.each([
  { bothRequired: false, requiredFits: true, scenario: 'reads the required document if it fits on its own' },
  {
    bothRequired: false,
    requiredFits: false,
    scenario: 'keeps the exact error if the required document still does not fit',
  },
  { bothRequired: true, requiredFits: true, scenario: 'keeps both required documents after an explicit page splits' },
])('$scenario after combined evidence overflows', async ({ bothRequired, requiredFits }) => {
  const dealId = 'd1';
  const requiredDoc = doc(1, 'Credit Agreement.pdf');
  const secondDoc = doc(2, 'Search Result.pdf');
  const records = [requiredDoc, secondDoc];
  const requiredDocs = bothRequired ? records : [requiredDoc];
  const refusal = Object.assign(new Error('Provider context limit exceeded'), { code: 'toolong' });
  const requiredRefusal = Object.assign(new Error('Required attachment exceeds context limit'), {
    code: 'toolong', provider: 'Test Provider', model: 'test-model',
  });
  const attempts: { paged: boolean; names: string[] }[] = [];
  const result = await readWithEvidence({
    docs: withEvidenceDocs({
      attachedRoom: () => 'Attachments',
      records: () => records,
      wanted: async () => [],
    }),
    dealId,
    explicit: requiredDocs.map(({ docId }) => docId),
    ask: 'Read the credit agreement',
    width: 2,
    clean: new Map(),
    pairs: new Map(),
    note: () => undefined,
    read: async (_ask, _required, must, page) => {
      const sent = page ?? records
        .filter((rec) => must.includes(rec.docId) || rec === secondDoc)
        .map((rec) => ({ dealId, rec }));
      attempts.push({ paged: page !== undefined, names: sent.map(({ rec }) => rec.name) });
      if (sent.length > 1) throw refusal;
      if (!requiredFits) throw requiredRefusal;
      return ok({ reply: { paragraphs: ['The credit agreement was read.'] }, sent });
    },
  });
  const bothNames = ['Credit Agreement.pdf', 'Search Result.pdf'];
  expect(attempts).toEqual([
    { paged: false, names: bothNames },
    ...(bothRequired ? [{ paged: true, names: bothNames }] : []),
    { paged: true, names: ['Credit Agreement.pdf'] },
    ...(bothRequired ? [{ paged: true, names: ['Search Result.pdf'] }] : []),
  ]);
  if (requiredFits) {
    expect(result).toEqual(ok({
      reply: { paragraphs: ['The credit agreement was read.'] },
      sent: requiredDocs.map((rec) => ({ dealId, rec })),
    }));
  } else {
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'failed',
        cause: 'Test Provider (test-model): Credit Agreement.pdf: Required attachment exceeds context limit',
      },
    });
  }
});
