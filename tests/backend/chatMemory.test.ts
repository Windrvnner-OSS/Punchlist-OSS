// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { ToolMode } from '../../src/backend/agentKit';
import { ask, setup, val } from './reviewKit';

const OLD = 'The initial draw is EUR 10 million. See doc_ffffffffffffffffffffffff.';
const CURRENT = 'The initial draw is EUR 12 million.';
const MEMORY = [{ topic: 'financing', text: OLD }];
const REPLIES = [
  { tool: 'memory', command: 'view', path: '/memories' },
  { tool: 'memory', command: 'view', path: '/memories/financing' },
  { tool: 'memory', command: 'str_replace', path: '/memories/financing', old_str: OLD, new_str: CURRENT },
  { text: 'The initial draw is EUR 12 million. [^absent]', sources: [] },
];

async function run(mode: ToolMode, replies: object[], scope: object = {}, turns = replies.length) {
  const { ai, repo, svc, calls } = setup((_request, turn) => {
    const reply = replies[Math.min(turn, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    return reply;
  }, {}, { toolCalls: mode, turns });
  const deals = [
    { id: 'd1', name: 'Project Proseware', memory: [...MEMORY, { topic: 'parties', text: 'Hidden parties' }] },
    { id: 'd2', name: 'Project / North', memory: [{ topic: 'financing', text: 'The draw is GBP 8 million.' }] },
  ];
  val(await repo.transaction({
    writes: deals.map((data) => ({ kind: 'deal', id: data.id, data, expectedRev: null })),
    index: { dealId: '_', add: deals.map(({ id }) => ({ kind: 'deal', id })) },
  }));
  const converse = vi.spyOn(svc, 'converse');
  const answer = await ai.answer(ask('What is the initial draw?', scope));
  return { answer, calls, turns: converse.mock.calls.map(([request]) => request), repo };
}

it.each<ToolMode>(['native', 'inline'])('uses deal memory in the %s chat conversation', async (mode) => {
  const { answer, calls, turns, repo } = await run(mode, REPLIES);
  expect(answer).toMatchObject({
    ok: true, value: {
      text: 'The initial draw is EUR 12 million. [^absent]',
      memory: [{ topic: 'financing', text: CURRENT }],
    },
  });
  expect(calls).toHaveLength(4);
  expect(new Set(calls.map((call) => call.conversation)).size).toBe(1);
  expect(calls[0].system).toContain('Start by viewing /memories');
  expect(JSON.stringify(turns[0])).not.toContain(OLD);
  expect(calls[1].prompt).toContain('/memories/financing');
  expect(calls[2].prompt).toContain(OLD);
  expect(turns[3].prompt).toContain('This is turn 4 of at most 4');
  if (mode === 'inline') expect(turns[0].tools).toBeUndefined();
  else expect(turns[0].tools).toContainEqual(expect.objectContaining({ name: 'memory' }));
  expect(val(await repo.get('deal', 'd1'))?.envelope.data).toMatchObject({ memory: expect.arrayContaining(MEMORY) });
});

it.each<ToolMode>(['native', 'inline'])('returns a memory error and continues in %s', async (mode) => {
  const missing = { tool: 'memory', command: 'view', path: '/memories/missing' };
  const { answer, calls, turns } = await run(mode, [missing, missing, ...REPLIES]);
  expect(calls[1].prompt).toMatch(/Error: .+missing/);
  expect(calls[2].prompt).toMatch(/Error: .+missing/);
  if (mode === 'native') expect(turns[1].results?.[0]).toMatchObject({ isError: true });
  expect(answer).toMatchObject({ ok: true, value: { memory: [{ topic: 'financing', text: CURRENT }] } });
});

it('runs every memory call in a chat turn and returns each native result in order', async () => {
  const { answer, calls, turns } = await run('native', [[REPLIES[0], REPLIES[2]], REPLIES[3]]);
  expect(calls[1].prompt).toContain('/memories/financing');
  expect(turns[1].results).toHaveLength(2);
  expect(turns[1].results?.[0].text).toContain('/memories/financing');
  expect(turns[1].results?.[1].text).toContain(CURRENT);
  expect(val(answer).memory).toEqual([{ topic: 'financing', text: CURRENT }]);
});

it('can research after its memory turns and still answer within the default turn budget', async () => {
  const research = Array.from({ length: 21 }, (_, index) => ({
    tool: 'search', what: 'qa', query: `Financing condition ${index + 1}`,
  }));
  const replies = [...REPLIES.slice(0, -1), ...research, REPLIES[3]];
  const { answer, calls } = await run('native', replies, {}, 25);
  expect(val(answer)).toMatchObject({
    ending: 'answered', text: 'The initial draw is EUR 12 million. [^absent]',
    memory: [{ topic: 'financing', text: CURRENT }],
  });
  expect(calls).toHaveLength(25);
  expect(calls.at(-1)?.prompt).toContain('This is turn 25 of at most 25');
  expect(val(answer).research?.steps.filter(({ kind }) => kind === 'search')).toHaveLength(21);
});

it('carries an acknowledged memory edit on the provider failure', async () => {
  const error = Object.assign(new Error('Provider refused the final reply'), { code: 'cutoff' });
  const { answer, turns } = await run('native', [...REPLIES.slice(0, -1), error]);
  expect(turns[3].results?.[0].text).toContain(CURRENT);
  expect(answer).toMatchObject({
    ok: false, error: {
      cause: expect.stringContaining(error.message),
      agentMemory: { memory: [{ topic: 'financing', text: CURRENT }] },
    },
  });
});

const ALL_DEALS = { dealId: undefined };
const FIRST_TOPIC = '/memories/d1/financing';
const SECOND_TOPIC = '/memories/d2/financing';

function view(path: string) {
  return { tool: 'memory', command: 'view', path };
}

it('lists permanent ids and verbatim deal names in the opening all-deals prompt', async () => {
  const { turns } = await run('native', [REPLIES[3]], ALL_DEALS);
  expect(turns[0].prompt).toContain('d1: Project Proseware');
  expect(turns[0].prompt).toContain('d2: Project / North');
});

it.each<ToolMode>(['native', 'inline'])('reads both deals through memory in %s all-deals chat', async (mode) => {
  const { answer, calls, turns } = await run(mode, [
    view('/memories'), view(FIRST_TOPIC), view(SECOND_TOPIC), REPLIES[3],
  ], ALL_DEALS);
  expect(calls[0].system).toMatch(/read-only.*per-deal subfolders/i);
  expect(JSON.stringify(turns[0])).not.toMatch(/EUR 10 million|GBP 8 million|Hidden parties/);
  expect(calls[1].prompt).toContain(FIRST_TOPIC);
  expect(calls[1].prompt).toContain(SECOND_TOPIC);
  expect(calls[1].prompt).not.toContain('/parties');
  expect(calls[2].prompt).toContain(OLD);
  expect(calls[3].prompt).toContain('The draw is GBP 8 million.');
  expect(val(answer).memory).toBeUndefined();
});

it.each([
  { command: 'create', path: '/memories/d1/new', file_text: CURRENT },
  { command: 'str_replace', path: FIRST_TOPIC, old_str: OLD, new_str: CURRENT },
  { command: 'insert', path: FIRST_TOPIC, insert_line: 0, insert_text: CURRENT },
  { command: 'delete', path: FIRST_TOPIC },
  { command: 'rename', old_path: FIRST_TOPIC, new_path: '/memories/d1/renamed' },
])('refuses $command in all-deals chat', async (write) => {
  const { answer, turns, repo } = await run('native', [
    { tool: 'memory', ...write }, view('/memories'), view(FIRST_TOPIC), REPLIES[3],
  ], ALL_DEALS);
  expect(turns[1].results?.[0]).toMatchObject({ isError: true, text: expect.stringMatching(/read-only/i) });
  expect(turns[2].results?.[0].text).not.toMatch(/\/(new|renamed)\b/);
  expect(turns[3].results?.[0].text).toContain(OLD);
  expect(turns[3].results?.[0].text).not.toContain(CURRENT);
  expect(val(answer).memory).toBeUndefined();
  expect(val(await repo.get('deal', 'd1'))?.envelope.data).toMatchObject({ memory: expect.arrayContaining(MEMORY) });
});
