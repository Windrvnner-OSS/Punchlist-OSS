// @vitest-environment node
// A reply of several tool calls, native or as text (agentCalls.ts): every call runs, a list in the reply text is run as
// calls, a badly shaped one is asked again with its reason, and an answer beside calls is told it was not used.
import { describe, expect, it } from 'vitest';
import { citedSearchReply } from './aiCitationFixtures';
import { deal, finding, lockUpFindingTitle, setup, val, ask, type Call } from './aiKit';
import { Mem } from './reviewKit';
import { MemoryFailures } from '../adapters/failures';
import { NOT_USED } from '../../src/backend/agentCalls';
import type { ConverseInput } from '../../src/backend/service';

const BRIEF = 'These are the open findings on a deal';
const brief = { tool: 'brief' };
const search = { tool: 'search', what: 'documents', query: 'ratio' };
const DONE = { text: 'Done.', sources: [] };
const two = '{"tool": "brief"}{"tool": "brief"}';

async function run(turn: (c: Call, n: number) => unknown, mode: 'inline' | 'native') {
  const failures = new MemoryFailures();
  const reply = (c: Call) => (c.prompt.includes(BRIEF) ? { paragraphs: ['Lock-up first.'] } : citedSearchReply(c));
  const s = setup(reply, undefined, {
    talks: true, turn: turn as never, toolCalls: mode, shared: new Mem(), installId: 'pc', failures,
  });
  const seen: ConverseInput[] = [];
  const was = s.svc.converse.bind(s.svc);
  s.svc.converse = (input) => (seen.push(input), was(input));
  await deal(s.repo);
  await finding(s.repo, 'f_1', lockUpFindingTitle);
  const answered = val(await s.ai.answer(ask('Catch me up')));
  return { answered, seen, failures: failures.lines };
}

describe.each(['inline', 'native'] as const)('%s tool mode', (mode) => {
  it('runs every call of a list, and reads the answer of the next turn (8.T2)', async () => {
    const { answered, seen } = await run((_c, n) => (n === 1 ? [brief, search] : DONE), mode);
    expect(answered.text).toBe('Done.');
    const told = mode === 'native' ? seen[1].results!.map(({ text }) => text).join('\n') : seen[1].prompt;
    expect(told.indexOf('Lock-up first.')).toBeGreaterThanOrEqual(0);
    expect(told.indexOf('You searched documents for “ratio”')).toBeGreaterThan(told.indexOf('Lock-up first.'));
  });

  it('gives an answer beside calls the Not used result, and takes the next turn\'s answer (8.T4)', async () => {
    const early = { text: 'Early.', sources: [] };
    const { answered, seen } = await run((_c, n) => (n === 1 ? [brief, early] : DONE), mode);
    expect(answered.text).toBe('Done.');
    if (mode === 'native') expect(seen[1].results!.map(({ text }) => text)[1]).toBe(NOT_USED);
    else expect(seen[1].prompt).toContain(NOT_USED);
  });
});

describe('a reply of calls that is badly shaped is asked again with its reason (8.T3)', () => {
  const REASONS: [string, unknown, string][] = [
    ['two objects', two, 'Send several tool calls as one JSON list'],
    ['a list member that is not an object', [brief, 'read'], 'Call 2 of your list is not a tool call'],
    ['an empty list', [], 'Your list holds no tool call'],
  ];

  it.each(REASONS)('%s', async (_name, first, reason) => {
    const text = typeof first === 'string' ? first : JSON.stringify(first);
    const { answered, seen, failures } = await run((_c, n) => (n === 1 ? text : DONE), 'inline');
    expect(answered.text).toBe('Done.');
    expect(seen.map(({ prompt }) => prompt).filter((prompt) => prompt.includes(reason))).not.toHaveLength(0);
    const kept = failures.filter((line) => line.what.startsWith('rejected reply'));
    expect(kept.map((line) => line.reply)).toContain(text);
  });
});
