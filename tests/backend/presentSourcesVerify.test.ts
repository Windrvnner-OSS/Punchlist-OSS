// @vitest-environment node
import { markedAgainst, storedOutcome } from './comparisonFixture';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { verifyFindingPrompt } from '../../src/backend/verifyFindingPrompt';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import type { FailureLine } from '../../src/ports/failures';
import { Store } from '../../src/app/store';
import { AppStatus } from '../../src/app/actions/readStatus';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { mockSession } from '../adapters/mocks';
import { ok } from '../../src/domain/result';
import { memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import {
  affectsShown, clock, deal, finding, isAffectsAsk, isAgentAsk, itemsIn, question, recordsIn,
} from './reviewKit';

const reply = (stands: boolean) => JSON.stringify({ stands, reason: stands ? 'The terms stand.' : 'Terms differ.' });

async function verifyRoom(
  room: ReturnType<typeof roomAtScale>, count: number,
  answer: (prompt: string, names: string[]) => string = () => reply(false),
  sources = room.records.slice(0, count), outcome?: ReturnType<typeof storedOutcome>,
) {
  const calls: string[][] = [];
  const failures: FailureLine[] = [];
  const svc = new StandInService(({ prompt, files }) => {
    if (!prompt.includes('"stands": true')) return '{"text":"No other documents.","sources":[]}';
    const names = files.map(({ name }) => name.split('__')[1]);
    calls.push(names);
    return answer(prompt, names);
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(room.root, 'office', svc);
  if (outcome) {
    const view = docs.familyView;
    docs.familyView = (id, journal) => ({ ...view(id, journal), projected: [outcome] });
  }
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: sources.map(({ docId, name }) => ({ docId, doc: name, loc: 'p. 1' })),
  });
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, turns: 1, width: 2, retry: { sleep: async () => {} },
    failures: { record: (line) => { failures.push(line); return ok(undefined); }, read: () => failures },
  });
  try {
    return { calls, failures, result: val(await ai.checkAll({ dealId: 'd1', deep: true })) };
  } finally {
    await ai.close();
  }
}

it.each(['remote', 'deleted', 'departed', 'all departed'])('handles %s explicit evidence at verification', async (
  kind,
) => {
  const room = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [agreement, amendment] = room.records;
  const departed = kind === 'departed' || kind === 'all departed';
  if (kind !== 'remote') fs.unlinkSync(path.join(room.room, amendment.rel));
  const left = (record: typeof agreement) => ({
    v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: record.docId,
    left: { folder: room.room, rel: record.rel },
  });
  keepLines(room.root, [
    agreement, { ...amendment, pc: kind === 'remote' ? 'remote' : 'office' }, ...room.records.slice(2),
    ...(departed ? [left(amendment)] : []), ...(kind === 'all departed' ? [left(agreement)] : []),
  ]);
  const { calls, failures, result } = await verifyRoom(room, 2);
  expect(result.toReassess).toBe(kind === 'departed' ? 1 : 0);
  expect(result.unchecked?.findings).toBe(kind === 'departed' ? 0 : 1);
  expect(calls.every((names) => names.join() === agreement.name)).toBe(true);
  expect(calls.length).toBe(kind === 'departed' ? 1 : 0);
  expect(failures.some(({ cause }) => cause.includes(amendment.name))).toBe(true);
}, processTimeout);

it('carries the earlier reason across all explicit batches and lets the last batch decide', async () => {
  const room = roomAtScale();
  const own = room.records.slice(0, 8).map(({ name }) => name);
  const { calls, result } = await verifyRoom(room, own.length, (prompt, names) => {
    if (names.includes(own[0])) return reply(false);
    expect(prompt).toContain('Terms differ.');
    return names.includes(own.at(-1)!) ? reply(true) : reply(false);
  });
  expect(calls.flat()).toEqual(own);
  expect(result.toReassess).toBe(0);
  expect(result.unchecked?.findings).toBe(0);
}, processTimeout);

it('leaves the finding unchecked when a later verification reply is unusable', async () => {
  const room = roomAtScale([], 5);
  const { calls, result } = await verifyRoom(room, 3, (_prompt, names) =>
    names.includes(room.records[2].name) ? '{"stands":"undecided"}' : reply(false));
  expect(calls[0]).toEqual(room.records.slice(0, 2).map(({ name }) => name));
  expect(calls.at(-1)).toEqual([room.records[2].name]);
  expect(result.toReassess).toBe(0);
  expect(result.unchecked?.findings).toBe(1);
}, processTimeout);

it('verifies on all seven arrivals named by triage along with the original source', async () => {
  const room = roomAtScale();
  const [original, ...rest] = room.records;
  const arrivals = rest.slice(0, 7);
  const stable = rest.slice(7);
  keepLines(room.root, [original, ...stable]);
  const batches: string[][] = [];
  const svc = new StandInService((call) => {
    if (isAffectsAsk(call)) {
      const named = affectsShown(call).docs.filter((id) => arrivals.some(({ docId }) => docId === id));
      return JSON.stringify({ affected: named.length ? [`f_1 ${named.join(' ')}`] : [] });
    }
    if (call.prompt.includes('"stands": true')) {
      batches.push(call.files.map(({ name }) => name.split('__')[1]));
      return reply(true);
    }
    if (isAgentAsk(call) && call.prompt.includes('This is turn 1 of')) {
      return JSON.stringify({ tool: 'read', docs: [`vdr/${original.name}`] });
    }
    const items = isAgentAsk(call) ? recordsIn(call.prompt).filter(({ tag }) => tag === 'c1') : itemsIn(call);
    const where = [{ doc: original.docId, page: 1, quote: 'Contract 0' }];
    return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where })) });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(room.root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const checklist = () => ({ broad: [{ id: 'c1', text: 'Confirm contract terms' }], sector: [], product: [] });
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, checklist, width: 2 });
  try {
    val(await ai.firstPass('d1'));
    await finding(repo, 'f_1', 'Contract terms differ', {
      sources: [{ docId: original.docId, doc: original.name, loc: 'p. 1' }],
    });
    keepLines(room.root, room.records);
    val(await ai.firstPass('d1'));
    expect(batches.flat().sort()).toEqual([...arrivals, original].map(({ name }) => name).sort());
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each(['paired', 'unreadable', 'departed'])('keeps a comparison with its %s clean draft', async (mode) => {
  const room = roomAtScale(['Agreement Blackline.pdf', 'Agreement.pdf', 'Permit.pdf']);
  const [comparison, clean, permit] = room.records;
  const adjusted = mode === 'unreadable'
    ? { ...clean, pages: undefined, words: undefined, readError: 'The draft could not be read' } : clean;
  const marked = { ...comparison, ...markedAgainst(clean) };
  keepLines(room.root, [comparison, adjusted, permit, ...room.records.slice(3), ...(mode === 'departed' ? [{
    v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: clean.docId,
    left: { folder: room.room, rel: clean.rel },
  }] : [])]);
  const outcome = storedOutcome([marked, adjusted]);
  const verified = await verifyRoom(room, 2, () => reply(true), [comparison, permit], outcome);
  const { calls, failures, result } = verified;
  if (mode === 'unreadable') {
    expect(calls).toEqual([]);
    expect(result.unchecked?.findings).toBe(1);
    expect(failures.some(({ cause }) => cause.includes(clean.name) && cause.includes(comparison.name))).toBe(true);
  } else {
    expect(result.unchecked?.findings).toBe(0);
    expect(calls).toEqual(mode === 'paired' ? [[clean.name, comparison.name], [permit.name]]
      : [[comparison.name, permit.name]]);
  }
}, processTimeout);

it('asks to reconsider only after a previous look', () => {
  expect(verifyFindingPrompt('Terms', 'The terms differ.', '')).not.toContain('Reconsider');
  expect(verifyFindingPrompt('Terms', 'The terms differ.', '', undefined, {
    stands: false, reason: 'Terms differ.',
  })).toContain('Reconsider');
});

it.each(['other PC', 'departed'])('names withheld response evidence on %s', async (mode) => {
  const { root, room, records: [record, ...others] } = roomAtScale(['Amendment.pdf'], 2);
  if (mode === 'other PC') keepLines(root, [{ ...record, pc: 'other' }, ...others]);
  else {
    fs.unlinkSync(path.join(room, record.rel));
    keepLines(root, [record, ...others, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: record.docId,
      left: { folder: room, rel: record.rel },
    }]);
  }
  const svc = new StandInService(({ prompt }) => {
    if (prompt.includes('"affected"')) return '{"affected":["f_1 q_1"]}';
    return '{"text":"No other documents.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: [{ docId: record.docId, doc: record.name, loc: 'p. 1' }],
  });
  await question(repo, 'q_1', 1, 'Do the terms agree?', 'They differ.');
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, turns: 1, retry: { sleep: async () => {} } });
  try {
    expect(val(await ai.responses('d1'))).toMatchObject({
      marked: [], withheld: { f_1: expect.stringContaining(record.name) },
    });
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each(['other PC', 'departed'])('shows the %s evidence reason after hearing responses', async (mode) => {
  const dealId = `d_${'1'.repeat(26)}`;
  const findingId = `f_${'1'.repeat(26)}`;
  const questionId = `q_${'1'.repeat(26)}`;
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf'], 2);
  const [agreement, amendment] = records;
  if (mode === 'other PC') keepLines(root, [agreement, { ...amendment, pc: 'other' }], dealId);
  else {
    fs.unlinkSync(path.join(room, amendment.rel));
    keepLines(root, [...records, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: amendment.docId,
      left: { folder: room, rel: amendment.rel },
    }], dealId);
  }
  let verdicts = 0;

  const svc = new StandInService(({ prompt }) => {
    if (prompt.includes('"affected"')) return JSON.stringify({ affected: [`${findingId} ${questionId}`] });
    if (prompt.includes('"stands": true')) {
      verdicts++;
      return reply(true);
    }
    return '{"text":"No other documents.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo, dealId);
  const at = clock();
  const record = { dealId, rev: 1, createdAt: at, updatedAt: at };
  const findingData = {
    ...record, id: findingId, title: 'Contract terms differ', workstream: 'Legal', raisedAt: at, origin: 'ai',
    sources: records.map(({ docId, name }) => ({ docId, doc: name, loc: 'p. 1' })),
  };
  const questionData = { ...record, id: questionId, n: 1, text: 'Do the terms agree?', response: 'They differ.' };
  val(await repo.transaction({
    writes: [
      { kind: 'finding', id: findingId, data: findingData, expectedRev: null },
      { kind: 'question', id: questionId, data: questionData, expectedRev: null },
    ],
    index: { dealId, add: [{ kind: 'finding', id: findingId }, { kind: 'question', id: questionId }] },
  }));
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, turns: 1, retry: { sleep: async () => {} } });
  const store = new Store({
    repo, ai, docs, fs: {}, sheets: csvCodec, session: mockSession(), local: new MemoryLocal(), clock: { now: clock },
    ids: { next: (prefix) => `${prefix}_1` },
  });
  try {
    await store.loadDeal(dealId);
    await store.quiesce();
    expect(verdicts).toBe(mode === 'departed' ? 1 : 0);
    const status = val(await AppStatus.run(store, {}));
    const message = status.notices.map(({ text }) => text).join(' ');
    expect(message).toContain(amendment.name);
    expect(message).toMatch(mode === 'departed' ? /left the deal/i : /is not available here/i);
  } finally {
    store.dispose();
    await ai.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
