// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { nodeAi } from '../../src/backend/ai';
import { memoEvidenceAvailable, readWithEvidence } from '../../src/backend/readEvidence';
import { ok } from '../../src/domain/result';
import { CitationModel as StandInService } from './citationModel';
import { Mem, memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { processTimeout } from '../deadlines';
import { agentFinds, checkLines, deal, finding, isAgentAsk, recordsIn } from './reviewKit';

function changeEvidence(mode: string, root: string, room: string, records: ReturnType<typeof roomAtScale>['records']) {
  const [agreement, amendment, ...rest] = records;
  if (mode === 'unavailable') keepLines(root, [agreement, { ...amendment, pc: 'remote' }, ...rest]);
  if (mode === 'departed') {
    fs.unlinkSync(path.join(room, amendment.rel));
    keepLines(root, [...records, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: amendment.docId,
      left: { folder: room, rel: amendment.rel },
    }]);
  }
}

it.each(['unavailable', 'wide', 'departed'])('does not write up a risk from partial %s evidence', async (mode) => {
  const { root, room, records } = roomAtScale();
  const own = records.slice(0, mode === 'wide' ? 5 : 2);
  changeEvidence(mode, root, room, records);
  const batches: string[][] = [];
  const prompts: string[] = [];
  const ratings: string[] = [];
  const summaries: string[][] = [];
  const search = agentFinds({ d1: records }, [[records[0]]]);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(search(call));
    const { prompt, files } = call;
    if (prompt.startsWith('Rate each of these open findings')) {
      ratings.push(prompt);
      return '{"ratings":[{"id":"f_1","rating":"High"}]}';
    }
    if (prompt.includes('Write the summary of a deal memo')) {
      summaries.push(files.map(({ name }) => name.split('__')[0]));
      return '{"paragraphs":["The contract is under review."]}';
    }
    if (!prompt.includes('Write up this risk on the deal')) return '{}';
    prompts.push(prompt);
    const attached = own.filter(({ docId }) => files.some(({ name }) => name.startsWith(docId)));
    batches.push(attached.map(({ docId }) => docId));
    const cited = attached.at(-1)!;
    return JSON.stringify({
      paragraphs: ['The agreement covers the contract. [^1]'],
      sources: [{ doc: cited.docId, page: 1, quote: `Contract ${own.indexOf(cited)}` }],
    });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: own.map(({ name, docId }) => ({ doc: name, docId, loc: 'p. 1' })),
  });
  const ai = nodeAi({ docs, keeper, service: svc, repo, width: 2, retry: { sleep: async () => {} } });
  try {
    const memo = await ai.memo!('d1');
    expectOk(memo);
    const expected = mode === 'unavailable' ? [] : mode === 'departed' ? [own[0]] : own;
    expect(batches.flat()).toEqual(expected.map(({ docId }) => docId));
    expect(ratings).toHaveLength(mode === 'unavailable' ? 0 : 1);
    if (mode === 'departed' && memo.ok) expect(memo.value.summary.join(' ')).toContain(own[1].name);
    if (mode === 'wide') {
      expect(summaries.flat()).toEqual(own.map(({ docId }) => docId));
      expect(batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
      expect(prompts[1]).toContain('The agreement covers the contract.');
    }
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each(['unreadable', 'departed'])('names a %s cited document in reassessment', async (mode) => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [agreement, amendment] = records;
  if (mode === 'unreadable') {
    const unreadable = { ...amendment, pages: undefined, words: undefined, readError: 'Cannot read pages' };
    keepLines(root, [agreement, unreadable, ...records.slice(2)]);
  } else changeEvidence(mode, root, room, records);
  const search = agentFinds({ d1: records }, [[agreement]]);
  const judged: string[] = [];
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(search(call));
    if (call.prompt.includes('Reassess this finding')) judged.push(call.prompt);
    return JSON.stringify({
      body: ['The agreement covers the contract. [^1]'],
      sources: [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }],
    });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: [agreement, amendment].map(({ name, docId }) => ({ doc: name, docId, loc: 'p. 1' })),
  });
  const ai = nodeAi({
    docs: { ...docs, describe: undefined }, keeper, service: svc, repo, retry: { sleep: async () => {} },
  });
  try {
    const reassessed = await ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    if (mode === 'departed') {
      expect(reassessed).toMatchObject({ ok: true, value: { notice: expect.stringContaining(amendment.name) } });
      return;
    }
    expect(reassessed).toMatchObject({
      ok: false, error: { cause: expect.stringContaining('Amendment.pdf: Cannot read pages') },
    });
    expect(judged).toEqual([]);
  } finally {
    await ai.close();
  }
}, processTimeout);

it('batches the memo rating presence walk for 2,000 findings', async () => {
  const { root, records: [record] } = roomAtScale([], 1);
  const search = agentFinds({ d1: [record] }, [[record]]);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(search(call));
    if (call.prompt.startsWith('Rate each of these open findings')) {
      return JSON.stringify({ ratings: recordsIn(call.prompt).map(({ tag }) => ({ id: tag, rating: 'Low' })) });
    }
    return '{"paragraphs":["Summary"]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const confirm = vi.spyOn(docs, 'confirmPresent');
  const repo = memRepo();
  await deal(repo);
  for (let index = 0; index < 2_000; index++) {
    await finding(repo, `f_${index}`, 'Contract terms differ', {
      sources: [{ doc: record.name, docId: record.docId, loc: 'p. 1' }],
    });
  }
  const ai = nodeAi({ docs, keeper, service: svc, repo, retry: { sleep: async () => {} } });
  try {
    const memo = await ai.memo!('d1');
    expectOk(memo);
    expect(confirm.mock.calls.length).toBeLessThan(10);
  } finally {
    await ai.close();
  }
}, processTimeout);

it('reports a departed clean draft when reading the surviving comparison', async () => {
  const { root, room, records } = roomAtScale(['Comparison.pdf', 'Clean.pdf'], 2);
  changeEvidence('departed', root, room, records);
  const [comparison, clean] = records;
  const { docs } = pc(root, 'office');
  const notice = vi.fn();
  const result = await readWithEvidence({
    docs, dealId: 'd1', explicit: [comparison.docId], ask: 'Read the comparison', width: 2,
    clean: new Map(), pairs: new Map([[comparison.docId, clean.docId]]),
    note: () => {}, notice,
    read: async (_ask, _required, ids) => {
      expect(ids).toEqual([comparison.docId]);
      return ok({ reply: { text: 'The surviving comparison' }, sent: [] });
    },
  });
  expectOk(result);
  expect(notice).toHaveBeenCalledWith([expect.stringContaining(clean.name)]);
}, processTimeout);

it('withholds a memo rating while a cited comparison’s clean draft is unavailable', async () => {
  const { root, room, records } = roomAtScale(['Comparison.pdf', 'Clean.pdf'], 2);
  changeEvidence('unavailable', root, room, records);
  const [comparison, clean] = records;
  const { docs } = pc(root, 'office');
  const findings = [{
    id: 'f_1', title: 'Terms differ', body: [], workstream: 'Legal', status: 'open', origin: 'human',
    sources: [{ docId: comparison.docId, doc: comparison.name, loc: 'p. 1' }],
  }];
  expect(await memoEvidenceAvailable(docs, 'd1', findings, () => {}, () => {},
    new Map([[comparison.docId, clean.docId]]))).toEqual([]);
}, processTimeout);

it('shows a finding with a saved rating as unrated while its cited evidence is withheld', async () => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf'], 2);
  const search = agentFinds({ d1: records }, [[records[0]]]);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(search(call));
    const { prompt } = call;
    if (prompt.startsWith('Rate each of these open findings')) {
      return '{"ratings":[{"id":"f_1","rating":"Low"}]}';
    }
    if (prompt.includes('Write the summary of a deal memo')) {
      return '{"paragraphs":["The contract is under review."]}';
    }
    return '{"text":"No other documents.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const shared = new Mem();
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: records.map(({ docId, name }) => ({ docId, doc: name, loc: 'p. 1' })),
  });
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, turns: 1, retry: { sleep: async () => {} } });
  try {
    const memo = await ai.memo('d1');
    expectOk(memo);
    expect(val(memo).ratings).toEqual({ f_1: 'Low' });
    expect(checkLines(shared).flatMap(({ rated }) => rated ?? [])).toContainEqual(
      expect.objectContaining({ id: 'f_1', rating: 'Low' }),
    );
  } finally {
    await ai.close();
  }
  changeEvidence('unavailable', root, room, records);
  const next = pc(root, 'office', svc);
  const reopened = nodeAi({ ...next, shared, service: svc, repo, turns: 1, retry: { sleep: async () => {} } });
  try {
    const memo = val(await reopened.memo('d1'));
    expect(memo.ratings).not.toHaveProperty('f_1');
    expect(memo.summary.join(' ')).toContain(records[1].name);
  } finally {
    await reopened.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
