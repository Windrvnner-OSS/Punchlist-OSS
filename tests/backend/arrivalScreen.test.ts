// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { callLog, wrapService } from '../../src/backend/callLog';
import { directWorkbookReader } from '../../src/backend/modelDocuments';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import type { Checklist } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { MemoryFailures } from '../adapters/failures';
import { tooLong } from '../../src/backend/limits';
import {
  agentReads, isAgentAsk, setup, deal, val, doc, itemsIn, affectsShown, affectedAs, isAffectsAsk,
  OK, sentNames, Mem, type Call,
} from './reviewKit';

const LIST: Checklist = {
  broad: Array.from({ length: 12 }, (_, i) => ({
    id: `i${i + 1}`, text: `Point ${i + 1} of the finance documents is in order`,
  })),
  product: [],
  sector: [],
};
const settled = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const DESCRIBED = (n: number) =>
  doc(n, `Described ${n}.pdf`, { summary: `Described document ${n}.`, keywords: ['described'] });
const arrival = (n: number) => doc(n, `Notice ${n}.pdf`, { rel: `Notes/Notice ${n}.pdf` });
const summaryOf = (recs: Record<string, DocRecord[]>, n: number) =>
  recs.d1.find((r) => r.name === `Notice ${n}.pdf`)?.summary;
/** a reply that describes every document the question shows, and says item 1 is affected by the first */
const describesAll = (summary: string) => (c: Call) => ({
  descriptions: affectsShown(c).docs.map((id) => ({ docId: id, summary })),
  ...affectedAs(c, 'C1 N1'),
});
const wholeRow = (id: string, summary: string) => `{"docId": "${id}", "summary": "${summary}", "keywords": []}`;

/** a deal whose first pass is over, so that what is added next is an arrival */
async function settledDeal(more: Parameters<typeof setup>[2] = {}, count = 3) {
  const recs = { d1: Array.from({ length: count }, (_, i) => DESCRIBED(i + 1)) };
  const s = setup(settled, recs, { checklist: () => LIST, describes: true, ...more });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  return { s, recs };
}

describe('descriptions during arrival screening (#1442)', () => {
  it('describes an arrival in the same call that says what it affects, with no call of its own', async () => {
    const { s, recs } = await settledDeal({ affects: describesAll('A termination notice.') });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    await s.ai.described('d1');
    expect(s.affectCalls.map((c) => sentNames(c))).toEqual([['Notice 30.pdf']]);
    expect(summaryOf(recs, 30)).toBe('A termination notice.');
    expect(s.describeCalls).toHaveLength(0);
    expect(s.affectCalls[0].prompt).toContain('Notice 30');
  });

  it('keeps the impact when a description names a document that was not attached or has no summary', async () => {
    const unseen = 'doc_ffffffffffffffffffffffff';
    const { s, recs } = await settledDeal({
      local: new Mem(),
      affects: (c) => (c.files.length ? {
        descriptions: [{ docId: unseen, summary: 'Not shown.' }, { docId: affectsShown(c).docs[0], summary: ' ' }],
        ...affectedAs(c, 'C1 N1'),
      } : { affected: [] }),
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => c.files.length)).toEqual([1]);
    expect(summaryOf(recs, 30)).toBeUndefined();
    expect(await s.ai.callLog()).toContainEqual(expect.objectContaining({
      replies: expect.arrayContaining([expect.stringContaining(unseen)]),
      errors: expect.arrayContaining([expect.stringContaining('No usable arrival summary')]),
    }));
  });

  it('asks for impact again without the files when it names an id that was not shown; descriptions stay', async () => {
    const failures = new MemoryFailures();
    const { s, recs } = await settledDeal({
      failures, local: new Mem(),
      affects: (c) => (c.files.length
        ? { descriptions: [{ docId: affectsShown(c).docs[0], summary: 'A notice.' }], affected: ['i_unknown N1'] }
        : affectedAs(c, 'C1 N1')),
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => c.files.length)).toEqual([1, 0]);
    expect(summaryOf(recs, 30)).toBe('A notice.');
    // the call without the files is told what the combined reply named without being shown
    expect(s.affectCalls[1].prompt).toContain('Your last reply named "i_unknown"');
    // the refused impact is kept with the id it named and the reply as it came
    const kept = failures.lines.filter((line) => line.what === 'rejected reply');
    expect(kept).toHaveLength(1);
    expect(kept[0].cause).toContain('"i_unknown"');
    expect(kept[0].reply).toContain('i_unknown N1');
    expect(await s.ai.callLog()).toContainEqual(expect.objectContaining({
      replies: expect.arrayContaining([kept[0].reply]),
      errors: expect.arrayContaining([expect.stringContaining('i_unknown')]),
    }));
  });

  it('keeps a cut-off reply as it was cut when its impact names an id that was not shown', async () => {
    const failures = new MemoryFailures();
    const { s, recs } = await settledDeal({
      failures,
      affects: (c) => (c.files.length
        ? '{"affected": ["i_unknown N1"], "descriptions": [{"docId": "cut off here'
        : affectedAs(c, 'C1 N1')),
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    const kept = failures.lines.filter((line) => line.what === 'rejected reply');
    expect(kept).toHaveLength(1);
    expect(kept[0].reply).toBe('{"affected": ["i_unknown N1"], "descriptions": [{"docId": "cut off here')
  });

  it('logs an unshown ID in the retained prefix of a text-only cutoff', async () => {
    const reply = '{"affected":["i_unknown N1","another pair","unfinished';
    const { s, recs } = await settledDeal({ local: new Mem(), affects: () => reply });
    recs.d1.push(DESCRIBED(30));
    val(await s.ai.firstPass('d1'));
    expect(await s.ai.callLog()).toContainEqual(expect.objectContaining({
      replies: expect.arrayContaining([reply]),
      errors: expect.arrayContaining([expect.stringContaining('i_unknown')]),
    }));
  });

  it('sends the lists as a shared prefix beside the files, and reads the descriptions', async () => {
    const describesOnly = (c: Call) => ({
      descriptions: affectsShown(c).docs.map((id) => ({ docId: id, summary: 'A notice.' })),
      affected: [],
    });
    const { s, recs } = await settledDeal({ affects: describesOnly });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    await s.ai.described('d1');
    const call = s.svc.calls.find(isAffectsAsk);
    expect(call?.shared).toContain('These are the checklist items already settled');
    expect(call?.prompt).not.toContain('These are the checklist items already settled');
    expect(sentNames(s.affectCalls[0])).toEqual(['Notice 30.pdf']);
    expect(summaryOf(recs, 30)).toBe('A notice.');
  });

  it('keeps the impact and the descriptions before the last entry of a reply cut off in the descriptions', async () => {
    const { s, recs } = await settledDeal({
      affects: (c) => {
        const [a, b, third] = affectsShown(c).docs;
        const [pair] = affectedAs(c, 'C1 N1').affected;
        return `{"affected": ["${pair}"], "descriptions": [${wholeRow(a, 'First.')}, ${wholeRow(b, 'Second.')}, `
          + `{"docId": "${third}", "summary": "Cut sho`;
      },
    });
    recs.d1.push(arrival(30), arrival(31), arrival(32));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => c.files.length)).toEqual([3]);
    // the entry just before the cut may itself be short, so it is not kept
    expect([30, 31, 32].map((n) => summaryOf(recs, n))).toEqual(['First.', undefined, undefined]);
  });

  it('asks again, without the files, for the impact a reply cut off inside it did not name', async () => {
    const { s, recs } = await settledDeal({
      affects: (c) => {
        if (!c.files.length) return affectedAs(c, 'C2 N1');
        const { affected } = affectedAs(c, 'C1 N1', 'C2 N1');
        // the second pair stops after its target
        return `{"affected": ["${affected[0]}", "${affected[1].split(' ')[0]}`;
      },
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls[0].files).toHaveLength(1);
    const [, cutPairTarget] = affectsShown(s.affectCalls[0]).items;
    expect(s.affectCalls.slice(1).some((c) => affectsShown(c).items.includes(cutPairTarget))).toBe(true);
    const later = s.affectCalls.slice(1);
    expect(later.every((c) => !c.files.length && !c.prompt.includes('Attached documents'))).toBe(true);
    expect(summaryOf(recs, 30)).toBe('This is Notice 30.pdf.');
  });

  it('uses text-only screening after a refusal and describes the arrival during the check', async () => {
    const { s, recs } = await settledDeal({
      affects: (c) => {
        if (c.files.length) throw tooLong('Too long');
        return affectedAs(c, 'C1 N1');
      },
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => c.files.length)).toEqual([1, 0]);
    expect(summaryOf(recs, 30)).toBe('This is Notice 30.pdf.');
    expect(s.describeCalls.map((call) => sentNames(call))).toEqual([['Notice 30.pdf']]);
  });

  it('leaves a document another PC is describing out of the call, and lets go of its own claims', async () => {
    const shared = new Mem();
    const { s, recs } = await settledDeal({ shared, installId: 'office', affects: describesAll('A notice.') });
    const held = arrival(30);
    const claim = { keys: [`describe:${held.docId}`], pc: 'home', until: '2099-01-01T00:00:00.000Z' };
    shared.append('checks-home-d1.jsonl', `${JSON.stringify({ v: 1, at: '2026-11-10T09:00:00.000Z', claim })}\n`);
    recs.d1.push(held, arrival(31));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => sentNames(c))).toEqual([['Notice 31.pdf']]);
    expect(summaryOf(recs, 30)).toBeUndefined();
    expect(summaryOf(recs, 31)).toBe('A notice.');
    const mine = shared.read('checks-office-d1.jsonl') ?? '';
    expect(mine).toContain(`"release":{"keys":["describe:${arrival(31).docId}"]`);
  });

  it('describes new documents after a hundred are described, a handful of files to a question', async () => {
    const { s, recs } = await settledDeal({ affects: describesAll('A notice.') }, 100);
    recs.d1.push(...Array.from({ length: 250 }, (_, i) => arrival(1000 + i)));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...s.affectCalls.map((c) => c.files.length))).toBeLessThanOrEqual(8);
    expect(recs.d1.filter((r) => r.name.startsWith('Notice') && r.summary).length).toBeGreaterThanOrEqual(24);
    const kept = (r: DocRecord) => r.summary === `Described document ${r.name.replace(/\D/g, '')}.`;
    expect(recs.d1.filter((r) => r.name.startsWith('Described') && !kept(r))).toEqual([]);
  });

  it('attaches and describes every arriving draft without choosing a newest draft', async () => {
    const { s, recs } = await settledDeal({ affects: describesAll('A draft.') }, 2_000);
    const draft = (n: number, version: number) =>
      doc(n, `Merger Agreement v${version}.pdf`, { rel: `Drafts/Merger Agreement v${version}.pdf` });
    recs.d1.push(draft(2_001, 3), draft(2_002, 4));
    val(await s.ai.firstPass('d1'));
    const names = ['Merger Agreement v3.pdf', 'Merger Agreement v4.pdf'];
    expect(s.affectCalls.map((c) => sentNames(c))).toEqual([names]);
    const summaries = recs.d1.filter((r) => names.includes(r.name)).map(({ summary }) => summary);
    expect(summaries).toEqual(['A draft.', 'A draft.']);
  });

  it('does not count a failed try against a document when the service could not be reached', async () => {
    let down = true;
    const unreachable = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
    const { s, recs } = await settledDeal({
      affects: (c) => {
        if (down && c.files.length) throw unreachable();
        return describesAll('A notice.')(c);
      },
    });
    recs.d1.push(arrival(30));
    await s.ai.firstPass('d1');
    expect(summaryOf(recs, 30)).toBeUndefined();
    down = false;
    val(await s.ai.firstPass('d1'));
    expect(summaryOf(recs, 30)).toBe('A notice.');
  });
});

it.each([false, true])('revises a workbook description while screening new arrivals (unshown: %s)', async (unshown) => {
  const workbook = doc(52, 'Permits.xlsx');
  const recs = { d1: [DESCRIBED(1)] };
  const sheets = [{ name: 'Permits', grid: Array.from({ length: 2001 }, (_, row) => [`Permit ${row + 1}`]) }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'test', sheets: async () => sheets });
  const service = Object.assign(new StandInService(), { prepareWorkbook: directWorkbookReader(convert) });
  const agent = agentReads(recs);
  const reads: string[] = [];
  const local = new Mem();
  let firstReply = '';
  service.script = (call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    if (!isAffectsAsk(call)) return JSON.stringify(settled(call));
    if (!call.files.length) return JSON.stringify({ affected: [] });
    reads.push(call.files[0].text);
    const row = { first: 2001, last: 2001 };
    const range = { docs: [workbook.docId], sheet: 'Permits', rows: row, columns: { first: 1, last: 1 } };
    if (reads.length === 1) {
      firstReply = JSON.stringify({ affected: unshown ? ['i_unknown N1'] : [], ranges: [range] });
      return firstReply;
    }
    return JSON.stringify({ descriptions: [{ docId: workbook.docId, summary: 'Renewals' }] });
  };
  const { ai, repo } = setup(settled, recs, {
    local, service: wrapService(service, undefined, callLog(local)),
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    checklist: () => LIST, describes: true,
    wanted: async (_deal, ids) => recs.d1.filter((rec) => ids.includes(rec.docId)).map(({ docId, name }) =>
      ({ docId, name, read: () => name === workbook.name ? bytes : new Uint8Array() })),
  });
  await deal(repo);
  val(await ai.firstPass('d1'));
  recs.d1.push(workbook);
  val(await ai.firstPass('d1'));
  expect(reads).toHaveLength(2);
  expect(reads[1]).toContain('2001: Permit 2001');
  expect(recs.d1.find(({ docId }) => docId === workbook.docId)?.summary).toBe('Renewals');
  if (unshown) expect(await ai.callLog()).toContainEqual(expect.objectContaining({
    replies: [firstReply], errors: expect.arrayContaining([expect.stringContaining('i_unknown')]),
  }));
});
