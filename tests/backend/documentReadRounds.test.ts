// @vitest-environment node
import { expect, it } from 'vitest';
import type { Sent } from '../../src/backend/agentKit';
import { readDocumentRounds } from '../../src/backend/documentReadRounds';
import type { DocRecord } from '../../src/backend/documents';
import { fail, ok, resultValue } from '../../src/domain/result';
import { doc } from './reviewKit';

const dealId = 'd1';
const names = (records: Sent[]) => records.map(({ rec }) => rec.name);
const documents = (count: number) => Array.from({ length: count }, (_, index) =>
  doc(index + 1, `Agreement ${index + 1}.pdf`));

const refusal = Object.assign(new Error('Provider context limit exceeded'), {
  code: 'toolong', provider: 'Test Provider', model: 'test-model',
});

function runRead(
  records: DocRecord[], width: number, clean = new Map<string, DocRecord>(),
  { required = false, limit = Infinity, page = false } = {},
) {
  const calls: string[][] = [];
  const successful: string[][] = [];
  const result = readDocumentRounds({
    width, required, page,
    first: async () => [{ dealId, recs: records, left: [] }],
    cleanDrafts: () => clean,
    ask: async (sent) => {
      calls.push(names(sent));
      if (sent.length > limit) throw refusal;
      successful.push(names(sent));
      return ok({ paragraphs: ['The agreements were read.'] });
    },
    accept: (reply, sent) => ok({ reply, sent }),
    unusable: () => fail({ kind: 'failed', message: 'Unusable reply' }),
    followUp: async () => ({ added: [], kept: [] }),
    trace: () => undefined,
  });
  return { result, calls, successful };
}

function dealDocuments(id: string) {
  const records = Array.from({ length: 20 }, (_, index) => doc(index + 1, `${id} agreement ${index + 1}.pdf`));
  const pairs = new Map<string, DocRecord>();
  for (const index of [1, 7, 16]) {
    const clean = records[index];
    const blackline = doc(index + 2, clean.name.replace('.pdf', ' (blackline).pdf'));
    records[index + 1] = blackline;
    pairs.set(blackline.docId, clean);
  }
  return { dealId: id, recs: records, left: [], pairs };
}

it('reads forty documents across two deals once, keeping six blacklines with their clean drafts', async () => {
  const deals = [dealDocuments('d1'), dealDocuments('d2')];
  const calls: string[][] = [];
  const result = await readDocumentRounds({
    width: 8, required: true, page: false,
    first: async () => deals,
    cleanDrafts: (id) => deals.find((deal) => deal.dealId === id)!.pairs,
    ask: async (sent) => {
      calls.push(names(sent));
      return ok({ paragraphs: ['The agreements were read.'] });
    },
    accept: (reply, sent) => ok({ reply, sent }),
    unusable: () => fail({ kind: 'failed', message: 'Unusable reply' }),
    followUp: async () => ({ added: [], kept: [] }),
    trace: () => undefined,
  });
  expect(calls.every((call) => call.length <= 8)).toBe(true);
  for (const { recs, pairs } of deals) {
    for (const [id, clean] of pairs) {
      const blackline = recs.find(({ docId }) => docId === id)!;
      expect(calls.find((call) => call.includes(blackline.name))).toContain(clean.name);
    }
  }
  const expected = deals.flatMap(({ recs }) => recs.map(({ name }) => name)).sort();
  expect(expected).toHaveLength(40);
  expect(calls.flat().sort()).toEqual(expected);
  expect(names(resultValue(result).sent).sort()).toEqual(expected);
});

it('drains overflow before searching once for the first reply’s need', async () => {
  const records = documents(40);
  const expected = records.map(({ name }) => name);
  const supplement = doc(41, 'Signed amendment.pdf');
  const calls: string[][] = [];
  const result = await readDocumentRounds({
    width: 8, required: false, page: false,
    first: async () => [{ dealId, recs: records, left: [] }],
    cleanDrafts: () => new Map(),
    ask: async (sent, round) => {
      calls.push(names(sent));
      return ok(round === 1 ? { need: ['signed amendment'] } : { need: ['unrequested follow-up'] });
    },
    accept: (reply, sent) => ok({ reply, sent }),
    unusable: () => fail({ kind: 'failed', message: 'Unusable reply' }),
    followUp: async (read, _leftOver, need) => {
      expect(names(read)).toEqual(expected);
      expect(need).toEqual(['signed amendment']);
      return { added: [{ dealId, rec: supplement }], kept: read };
    },
    trace: () => undefined,
  });
  expect(calls.map((call) => call.length)).toEqual([8, 8, 8, 8, 8, 1]);
  expect(calls.flat()).toEqual([...expected, supplement.name]);
  expect(names(resultValue(result).sent)).toEqual([...expected, supplement.name]);
});

it('allows only the blackline and its clean draft to exceed width one', async () => {
  const records = documents(3);
  const clean = new Map([[records[1].docId, doc(4, 'Clean draft.pdf')]]);
  const { result, calls } = runRead(records, 1, clean);
  expect(names(resultValue(await result).sent)).toHaveLength(4);
  expect(calls).toEqual([['Agreement 1.pdf'], ['Clean draft.pdf', 'Agreement 2.pdf'], ['Agreement 3.pdf']]);
});

it.each([false, true])('reads the set-aside half after an eight-document refusal (page: %s)', async (page) => {
  const records = documents(8);
  const { result, calls, successful } = runRead(records, 8, undefined, { limit: 4, page });
  const expected = records.map(({ name }) => name);
  expect(names(resultValue(await result).sent)).toEqual(expected);
  expect(calls[0]).toEqual(expected);
  expect(successful).toEqual([expected.slice(0, 4), expected.slice(4)]);
});

it.each([false, true])('reports one unsplittable unit and its exact refusal (page: %s)', async (page) => {
  const records = documents(1);
  const clean = new Map([[records[0].docId, doc(2, 'Clean draft.pdf')]]);
  const { result, calls } = runRead(records, 1, clean, { limit: 1, page });
  expect(await result).toMatchObject({
    ok: false,
    error: {
      cause: 'Test Provider (test-model): Clean draft.pdf, Agreement 1.pdf: Provider context limit exceeded',
    },
  });
  expect(calls).toEqual([['Clean draft.pdf', 'Agreement 1.pdf']]);
});

it('drains pending evidence after replies without need', async () => {
  const { result, calls } = runRead(documents(3), 1);
  expect(names(resultValue(await result).sent)).toHaveLength(3);
  expect(calls.map((call) => call.length)).toEqual([1, 1, 1]);
});

it('names the failed and still-pending documents when a later round fails', async () => {
  const records = documents(3);
  const attempts: string[][] = [];
  const input = {
    width: 1, required: true, page: false,
    first: async () => [{ dealId, recs: records, left: [] }],
    cleanDrafts: () => new Map<string, DocRecord>(),
    ask: async (sent: Sent[]) => {
      attempts.push(names(sent));
      if (attempts.length === 2) {
        return fail({ kind: 'failed', message: 'Read failed', cause: 'Test Provider (test-model): File rejected' });
      }
      return ok({ paragraphs: ['The agreements were read.'] });
    },
    accept: (reply: Record<string, unknown>, sent: Sent[]) => ok({ reply, sent }),
    unusable: () => fail({ kind: 'failed', message: 'Unusable reply' }),
    followUp: async () => ({ added: [], kept: [] }),
    trace: () => undefined,
  };
  expect(await readDocumentRounds(input)).toMatchObject({
    ok: false,
    error: {
      message: 'Read failed',
      cause: 'Test Provider (test-model): File rejected\nUnread documents: Agreement 2.pdf, Agreement 3.pdf',
    },
  });
  expect(attempts).toEqual([['Agreement 1.pdf'], ['Agreement 2.pdf']]);
});

it('throws the original refusal text for a required read', async () => {
  const { result, calls } = runRead(documents(2), 8, undefined, { limit: 1, required: true });
  await expect(result).rejects.toMatchObject({ code: 'toolong', cause: refusal });
  expect(calls).toEqual([['Agreement 1.pdf', 'Agreement 2.pdf']]);
});
