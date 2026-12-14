// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { checkAgent } from '../../src/backend/agentCheckLoop';
import { AgentRun } from '../../src/backend/agentRun';
import { callsIn, callsProblem, readAgentReply, useCalls } from '../../src/backend/agentCalls';
import { FAILED_TWICE, ToolFailures } from '../../src/backend/agentFailures';
import { unusableTextLists } from '../../src/backend/retryReason';
import { createJobRunner } from '../../src/backend/jobRunner';
import { createGate } from '../../src/backend/modelGate';
import { wrapService } from '../../src/backend/callLog';
import { StandInService } from '../../src/backend/service';
import { pullParts } from '../../src/backend/workerFanIn';
import { withStopSignal } from '../../src/backend/signInToken';
import { deferred } from '../fixtures/deferred';
import type { AgentKit, AgentQuestion, TalkAsk } from '../../src/backend/agentKit';
import { treeKit } from '../../src/backend/agentTreeKit';
import { doc } from './reviewKit';
import { agent, answerOf, find, folder, ITEM, kitWith, question, RECORDS } from './agentCheckToolsKit';

const settings = vi.hoisted(() => ({ limit: 4 }));
vi.mock(import('../../src/control'), async (original) => {
  const actual = await original();
  const limits = { ...actual.control.limits, get modelAtOnce() { return settings.limit; } };
  return { ...actual, control: { ...actual.control, limits } };
});

it.each([false, true])('checks a 2,000-document room with 100 calls in one turn (over limit: %s)', async (over) => {
  const terms = Array.from({ length: 2_000 }, (_, index) => `subject${index.toString().padStart(4, '0')}`);
  const room = terms.map((term, index) => doc(index + 1, `${term}.pdf`, { words: [term] }));
  const items = terms.map((_, index) => `i_${index.toString(16).padStart(24, '0')}`);
  const calls = terms.slice(0, 100).map((query) => ({ tool: 'find', query }));
  const prompts: string[] = [];
  const message = items.map((id, index) => `${id}: Inspect ${terms[index]}.`).join('\n');
  const kit = {
    now: () => 0,
    records: () => room,
    tree: (dealId: string) => treeKit({
      dealId, records: room, shut: new Map(), clean: new Map(),
      where: ({ name }) => name, rank: (_not, query) => room.filter(({ words }) => words?.includes(query)),
    }),
    where: ({ name }: { name: string }) => name,
    send: async () => ({ files: [], listing: '', got: [] }),
    askJson: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      if (over && Buffer.byteLength(prompt) > Buffer.byteLength(prompts[0])) {
        throw Object.assign(new Error('stand-in (fast): input limit exceeded'), { code: 'toolong' });
      }
      return prompts.length === 1 ? { tool_calls: calls } : { items: [] };
    },
  } as unknown as AgentKit;
  const result = await checkAgent(kit, { turns: 2 }).check({
    model: 'fast', deals: ['d1'], message, items,
    withDeal: false, about: '', history: '', must: {},
  });
  expect(result.trail.map(({ q }) => q)).toEqual(terms.slice(0, 100));
  if (over) expect(result).toMatchObject({ outcome: 'failed', cause: 'stand-in (fast): input limit exceeded' });
  expect(prompts).toHaveLength(2);
  expect(prompts[1].match(/subject\d{4}\.pdf/g)).toEqual(terms.slice(0, 100).map((term) => `${term}.pdf`));
});

it('deduplicates adjacent calls and rejects malformed wrappers and bare lists', () => {
  const one = '{"tool":"find","query":"terms"}';
  const keys = ['tool', 'items', 'tool_calls'];
  expect(callsIn(readAgentReply(one + one, keys)!).calls).toHaveLength(1);
  expect(callsIn(readAgentReply(one, keys)!).calls).toHaveLength(1);
  const bad = [
    ['{"tool_calls":[]}', 'at least one'],
    ['{"tool_calls":[1]}', 'Call 1'],
    ['{"tool_calls":[{"text":"first"},{"text":"second"}]}', 'more than one answer'],
    ['[{"id":"i_1","result":"gap"}]', '"items" list'],
    [`[${one},${one}]`, 'Send several tool calls'],
  ];
  for (const [text, reason] of bad) expect(callsProblem(readAgentReply(text, keys))).toContain(reason);
  expect(unusableTextLists({ tool_calls: [{ tool: 'folder', lookFor: ['terms', 1] }] })).toBe(true);
});

function toolRun() {
  const recs = [doc(1, 'Lease.pdf'), doc(2, 'Permit.pdf'), doc(3, 'Survey.pdf')];
  const kit = { records: () => recs, where: ({ name }: { name: string }) => name } as unknown as AgentKit;
  const question = { deals: ['d1'], model: 'fast' } as AgentQuestion;
  const progress = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  return new AgentRun(kit, question, progress, { width: 2, searchPage: 25, chars: 10_000, limit: 20_000 });
}

it('keeps earlier reads when a later read is declined or asks for a document beyond the turn width', async () => {
  const run = toolRun();
  const turn = callsIn({ tool_calls: [
    { tool: 'read', docs: ['Lease.pdf'] },
    { tool: 'read', docs: ['Missing.pdf'] },
    { tool: 'read', docs: ['Permit.pdf', 'Survey.pdf'] },
  ] });
  await useCalls(run, turn, new ToolFailures(), ({ reply }) => run.read(reply.docs as string[], 2));
  expect(run.whole.map(({ rec }) => rec.name)).toEqual(['Lease.pdf', 'Permit.pdf']);
  expect(run.ledger.entries.map(({ text }) => text)).toEqual([
    expect.stringContaining(run.whole[0].rec.docId),
    expect.stringContaining('Missing.pdf'),
    expect.stringContaining('Not attached:'),
  ]);
  run.confirmRead(run.whole);
  run.discardPendingReads();
  expect(run.opened.map(({ rec }) => rec.name)).toEqual(['Lease.pdf', 'Permit.pdf']);
});

it('keeps refusal counts and reruns with their own calls at pool concurrency one', async () => {
  const original = settings.limit;
  settings.limit = 1;
  const run = toolRun();
  const failures = new ToolFailures();
  const reran: number[] = [];
  const turn = callsIn({ tool_calls: [
    { tool: 'brief', page: 1 }, { tool: 'brief', page: 2 }, { tool: 'brief', page: 1 },
  ] });
  try {
    await useCalls(run, turn, failures, ({ at }) => {
      run.rerunResult = () => { reran.push(at); };
      return at === 1 ? 'Good result' : run.refuse('Declined');
    });
  } finally {
    settings.limit = original;
  }
  const entries = run.ledger.entries;
  expect(entries.map(({ text }) => text)).toEqual(['Declined', 'Good result', `Declined\n${FAILED_TWICE}`]);
  expect(failures.tripped).toBe(true);
  for (const entry of entries) entry.rerun();
  expect(reran).toEqual([0, 1, 2]);
});

it('drains started calls and starts no more after a tool throws', async () => {
  const original = settings.limit;
  settings.limit = 2;
  const run = toolRun();
  const started: number[] = [];
  const first = deferred<string>();
  const sibling = deferred<string>();
  const ready = deferred<void>();
  const error = new Error('provider (fast): connection refused');
  const turn = callsIn({ tool_calls: Array.from({ length: 100 }, (_, page) => ({ tool: 'find', page })) });
  try {
    const running = useCalls(run, turn, new ToolFailures(), ({ at }) => {
      started.push(at);
      if (at === 1) ready.resolve();
      return at === 0 ? first.promise : sibling.promise;
    });
    const settled = running.then(() => undefined, (reason: unknown) => reason);
    await ready.promise;
    first.reject(error);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual([0, 1]);
    expect(run.ledger.entries).toEqual([]);
    sibling.resolve('Sibling finished.');
    expect(await settled).toBe(error);
    expect(run.ledger.entries.map(({ text }) => text)).toEqual(['Sibling finished.']);
  } finally {
    settings.limit = original;
  }
});

it('gives a batch the same check ledger as separate turns and counts model replies toward the cap', async () => {
  const tools = [find('Credit'), find('Letter'), find('ISDA')];
  const answer = answerOf({ id: ITEM, result: 'gap' });
  const batched = kitWith((turn) => turn === 1 ? { tool_calls: tools } : answer);
  const separate = kitWith((turn) => tools[turn - 1] ?? answer);
  const capped = kitWith(() => ({ tool_calls: tools }));
  await agent(batched.kit, 2).check(question());
  await agent(separate.kit, 4).check(question());
  const ledger = (prompt: string) => prompt.match(/1\. You searched[\s\S]*?(?=This is turn)/)?.[0];
  const batchLedger = ledger(batched.seen.prompts[1]);
  expect(batchLedger).toContain('3. You searched');
  const separateLedger = ledger(separate.seen.prompts[3]);
  expect(Buffer.byteLength(batchLedger!)).toBe(Buffer.byteLength(separateLedger!));
  const withoutFenceIds = (text: string) => text.replace(/(DOCUMENT TEXT) [a-f0-9-]{36}/g, '$1');
  expect(withoutFenceIds(batchLedger!)).toBe(withoutFenceIds(separateLedger!));
  expect(await agent(capped.kit, 3).check(question())).toMatchObject({ outcome: 'capped' });
  expect(capped.seen.prompts).toHaveLength(3);
});

it('takes a final check answer alongside calls without running the final tools', async () => {
  const { kit } = kitWith((turn) => turn === 1 ? find('Credit') : {
    tool_calls: [find('unneeded'), answerOf({ id: ITEM, result: 'gap', need: 'Consent' })],
  });
  const result = await agent(kit, 2).check(question());
  expect(result).toMatchObject({ outcome: 'answered', items: [{ id: ITEM, need: 'Consent' }] });
  expect(result.trail.map(({ q }) => q)).toEqual(['Credit']);
});

it.each([1, 4, 8])('drains nested folder parts under the per-call permit with limit %i', async (limit) => {
  settings.limit = limit;
  const run = toolRun();
  const names = ['first folder', 'second folder', 'first search', 'second search', 'third search'];
  const turn = callsIn({ tool_calls: [
    ...names.slice(0, 2).map((folder) => ({ tool: 'folder', folder })),
    ...names.slice(2).map((query) => ({ tool: 'search', query })),
  ] });
  let active = 0;
  let peak = 0;
  const work: string[] = [];
  const room = run.room();
  const gate = createGate({ max: () => limit });
  const service = wrapService(new StandInService(async ({ prompt }) => {
    peak = Math.max(peak, ++active);
    work.push(prompt);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return prompt;
  }), gate);
  async function dispatch({ at, tool }: { at: number; tool: string }) {
    if (tool === 'folder') {
      expect(run.room()).toBe(room / 2);
      await pullParts([1, 2, 3], async (part) => {
        await service.complete({ model: 'fast', prompt: `${names[at]} ${part}` });
      });
    } else {
      await service.complete({ model: 'fast', prompt: names[at] });
    }
    return names[at];
  }
  try {
    await createJobRunner(gate).map([turn], (batch) => useCalls(run, batch, new ToolFailures(), dispatch));
  } finally {
    settings.limit = 4;
  }
  expect(work).toEqual([
    'first folder 1', 'first folder 2', 'first folder 3', 'second folder 1', 'second folder 2',
    'second folder 3', 'first search', 'second search', 'third search',
  ]);
  expect(peak).toBe(Math.min(limit, 3));
  expect(run.ledger.entries.map(({ text }) => text)).toEqual(names);
});

it('keeps batch order when independent siblings finish in reverse order', async () => {
  const run = toolRun();
  const ready = deferred<void>();
  const values = ['First', 'Second', 'Third'];
  const releases = values.map(() => deferred<void>());
  const finished: string[] = [];
  const turn = callsIn({ tool_calls: values.map((query) => ({ tool: 'search', what: 'qa', query })) });
  const result = useCalls(run, turn, new ToolFailures(), async ({ at }) => {
    if (at === 2) ready.resolve();
    await releases[at].promise;
    finished.push(values[at]);
    return values[at];
  });
  await ready.promise;
  for (const release of releases.slice().reverse()) release.resolve();
  await result;
  expect(finished).toEqual(['Third', 'Second', 'First']);
  expect(run.ledger.entries.map(({ text }) => text)).toEqual(values);
});

it('sends each check tool result to the corresponding native call id', async () => {
  const received: TalkAsk[] = [];
  const reply = { tool_calls: [find('Credit'), folder('Finance/Facilities'), {
    tool: 'read', docs: [RECORDS[2].rel],
  }] };
  const { kit } = kitWith(() => null, {
    toolMode: () => 'native',
    talk: async (input) => {
      received.push(input);
      if (received.length === 1) return { reply, conversation: 'check', calls: ['find', 'folder', 'read'] };
      return { reply: answerOf({ id: ITEM, result: 'gap' }), conversation: 'check' };
    },
  });
  const result = await agent(kit).check(question());
  expect(result.docs).toEqual([RECORDS[2].docId]);
  expect(received[1].results).toEqual([
    { id: 'find', text: expect.stringContaining('You searched for “Credit”') },
    { id: 'folder', text: expect.stringContaining('Folder “Finance/Facilities”') },
    { id: 'read', text: expect.stringContaining('You asked to read') },
  ]);
});

it('reports the first failed call in reply order when two started calls fail', async () => {
  const run = toolRun();
  const ready = deferred<void>();
  const first = deferred<string>();
  const second = deferred<string>();
  const turn = callsIn({ tool_calls: [{ tool: 'find', page: 1 }, { tool: 'find', page: 2 }] });
  const running = useCalls(run, turn, new ToolFailures(), ({ at }) => {
    if (at === 1) ready.resolve();
    return at === 0 ? first.promise : second.promise;
  });
  const outcome = running.then(() => undefined, (error: unknown) => error);
  await ready.promise;
  const primary = new Error('First call failed');
  second.reject(new Error('Second call failed earlier'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  first.reject(primary);
  expect(await outcome).toBe(primary);
});

const CALL_KEYS = ['tool', 'items', 'text', 'tool_calls'];
const FIND_CALL = '{"tool":"find","query":"lease"}';
const READ_CALL = '{"tool_calls":[{"tool":"read","docs":["Lease.pdf"]}]}';
const TEXT_ANSWER = '{"text":"The lease was found."}';

const FENCED_READ = '```json\n' + READ_CALL + '\n```';

it.each([
  ['comma', FIND_CALL + ',' + READ_CALL, ',' + FIND_CALL],
  ['prose', FIND_CALL + '\nThen read the lease.\n' + READ_CALL, '\nRepeat the search.\n' + FIND_CALL],
  ['two fences', '```json\n' + FIND_CALL + '\n```\n' + FENCED_READ, '\n```json\n' + FIND_CALL + '\n```'],
  ['prose before a fence', FIND_CALL + '\n' + FENCED_READ, '\n' + FIND_CALL],
])('reads calls in order and once each when separated by %s', (_, text, repeated) => {
  for (const raw of [text, text + repeated]) {
    const reply = readAgentReply(raw, CALL_KEYS)!;
    expect(callsProblem(reply)).toBe(false);
    expect(callsIn(reply).calls.map(({ tool }) => tool)).toEqual(['find', 'read']);
  }
});

it.each([
  ['stray opening bracket', 'Looking [at docs {"tool":"find"} {"tool":"read"}'],
  ['quoted measurement in prose', '[the 36" screen] {"tool":"find"}{"tool":"read"}'],
  ['bracketed prose', 'see [x {"tool":"find"}]{"tool":"read"}'],
  ['call with a text field', '{"tool":"find","text":"why"} {"tool":"read"}'],
])('reads all top-level calls with %s', (_, text) => {
  const reply = readAgentReply(text, CALL_KEYS)!;
  expect(callsProblem(reply)).toBe(false);
  expect(callsIn(reply).calls.map(({ tool }) => tool)).toEqual(['find', 'read']);
});

const NOTES_ANSWER = '{"notes":"Answer notes."}';

it.each([
  ['call then answer', [FIND_CALL + TEXT_ANSWER, FIND_CALL + NOTES_ANSWER]],
  ['answer then call', [TEXT_ANSWER + FIND_CALL, NOTES_ANSWER + FIND_CALL]],
  ['wrapped call and answer', ['{"tool_calls":[' + FIND_CALL + ',' + TEXT_ANSWER + ']}']],
])('re-asks for %s', (_, replies) => {
  for (const text of replies) {
    expect(callsProblem(readAgentReply(text, CALL_KEYS))).toContain('both tool calls and an answer');
  }
});

it('re-asks when two different answers appear', () => {
  for (const second of ['{"items":[]}', NOTES_ANSWER]) {
    expect(callsProblem(readAgentReply(TEXT_ANSWER + second, CALL_KEYS))).toContain('more than one answer');
  }
});

it.each([
  'Calls: [{"tool":"find"},{"tool":"read"}]',
  '{"tool":"find"}\n[{"tool":"read"}]',
])('re-asks for a wrapper when a bare call list appears in %s', (text) => {
  expect(callsProblem(readAgentReply(text, CALL_KEYS))).toContain('Send several tool calls');
});

it('reads a call after a braced aside', () => {
  const reply = readAgentReply('Here is {my plan}: ' + FIND_CALL, CALL_KEYS);
  expect(reply).toEqual({ tool: 'find', query: 'lease' });
});

it.each([
  ['trailing prose aside', '{"text":"Answer"} Note: {see doc}', { text: 'Answer' }],
  ['empty object', '{"text":"Done"} {}', { text: 'Done' }],
  ['identical answer', TEXT_ANSWER + TEXT_ANSWER, { text: 'The lease was found.' }],
  ['equal answer', '{"text":"Done","sources":[]} {"sources":[],"text":"Done"}', { text: 'Done', sources: [] }],
])('reads one answer with %s', (_, text, expected) => {
  expect(readAgentReply(text, CALL_KEYS)).toEqual(expected);
});

it('uses the same reading rule for wrapped asides and duplicate calls', () => {
  const text = '{"tool_calls":[{},' + FIND_CALL + ',{"query":"lease","tool":"find"},{"tool":"read","items":[]}]}';
  const reply = readAgentReply(text, CALL_KEYS)!;
  expect(callsProblem(reply)).toBe(false);
  expect(callsIn(reply).calls.map(({ tool }) => tool)).toEqual(['find', 'read']);
  expect(callsIn(reply).answer).toBeUndefined();
});

it('reads a single tool with text as one call', () => {
  const reply = readAgentReply('{"tool":"add_questions","text":"One question"}', CALL_KEYS)!;
  expect(callsIn(reply).calls).toMatchObject([{ at: 0, tool: 'add_questions' }]);
  expect(callsIn(reply).answer).toBeUndefined();
});

it('records queued calls skipped by an ambient stop', async () => {
  const run = toolRun();
  const stop = new AbortController();
  const calls = Array.from({ length: 10 }, () => ({ tool: 'find' }));
  await withStopSignal(stop.signal, () => useCalls(run, callsIn({ tool_calls: calls }), new ToolFailures(), () => {
    stop.abort();
    return 'Finished';
  }));
  expect(run.ledger.entries.map(({ callAt }) => callAt)).toEqual(calls.map((_, at) => at));
  expect(run.ledger.entries.map(({ text }) => text)).toEqual(['Finished', ...Array(9).fill('Not run.')]);
});

it('starts calls in order and waits for earlier serial calls', async () => {
  const run = toolRun();
  const started: number[] = [];
  const releaseQuestions = deferred<void>();
  const releaseBrief = deferred<void>();
  const turn = callsIn({ tool_calls: [
    { tool: 'add_questions' }, { tool: 'find' }, { tool: 'search', what: 'qa' },
    { tool: 'brief' }, { tool: 'brief' }, { tool: 'find' },
  ] });
  const running = useCalls(run, turn, new ToolFailures(), async ({ at }) => {
    started.push(at);
    if (at === 0) await releaseQuestions.promise;
    if (at === 3) await releaseBrief.promise;
    return String(at);
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const beforeQuestions = started.slice();
  releaseQuestions.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const beforeBrief = started.slice();
  releaseBrief.resolve();
  await running;
  expect(beforeQuestions).toEqual([0, 1]);
  expect(beforeBrief).toEqual([0, 1, 2, 3]);
  expect(started).toEqual([0, 1, 2, 3, 4, 5]);
});

it('reports the same call scope error for reruns and refusals', () => {
  const run = toolRun();
  expect(() => run.refuse('Declined')).toThrow('A tool can decline only inside its call scope');
  expect(() => {
    run.rerunResult = () => undefined;
  }).toThrow('A tool can decline only inside its call scope');
});
