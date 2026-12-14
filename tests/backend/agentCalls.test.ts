import { describe, expect, it } from 'vitest';
import { callsProblem, turnOf } from '../../src/backend/agentCalls';
import { topLevelObjects } from '../../src/backend/lenient';

const call = (tool: string, extra: Record<string, unknown> = {}) => ({ tool, ...extra });

describe('turnOf reads a reply as calls and an answer', () => {
  it('reads a string tool as one call', () => {
    const reply = call('find', { query: 'x' });
    expect(turnOf(reply)).toMatchObject({ calls: [reply], answer: null });
  });

  it('reads a list as its calls in order, a member with no tool as the answer', () => {
    const answer = { text: 'done' };
    const reply = { tool: [call('find'), answer, call('read')] };
    expect(turnOf(reply)).toMatchObject({ calls: [call('find'), call('read')], answer });
  });

  it('reads a reply with no tool as the answer', () => {
    const reply = { text: 'done' };
    expect(turnOf(reply)).toMatchObject({ calls: [], answer: reply });
  });

  it('joins every call\'s notes in call order', () => {
    const reply = { tool: [call('find', { notes: 'one' }), call('read', { notes: 'two' })] };
    expect(turnOf(reply).notes).toBe('one two');
  });
});

describe('callsProblem names a bad shape', () => {
  const two = '{"tool": "find"}{"tool": "read"}';

  it('asks for a list when two objects with a tool are not in one', () => {
    const problem = callsProblem(two, { tool: 'find' });
    expect(problem).toBe('Send several tool calls as one JSON list: [{"tool": …}, {"tool": …}].');
  });

  it('accepts the same two calls in a list, and one call alone', () => {
    const list = '[{"tool": "find"}, {"tool": "read"}]';
    expect(callsProblem(list, { tool: [call('find'), call('read')] })).toBe(false);
    expect(callsProblem('{"tool": "find"}', call('find'))).toBe(false);
    expect(callsProblem('{"text": "x"}', { text: 'x' })).toBe(false);
  });

  it('names the member of a list that is not a tool call', () => {
    const problem = callsProblem('', { tool: [call('find'), 'read', call('x')] });
    expect(problem).toBe('Call 2 of your list is not a tool call: give each call as {"tool": …, …}.');
    expect(callsProblem('', { tool: [call('find'), { tool: 4 }] })).toMatch(/^Call 2 of your list/);
  });

  it('rejects an empty list', () => {
    expect(callsProblem('[]', { tool: [] })).toBe('Your list holds no tool call. Call a tool or answer.');
  });

  it('has nothing to say about a reply that could not be read', () => {
    expect(callsProblem('nothing', null)).toBe(false);
  });
});

it('topLevelObjects gives every top-level object of a text, parsed', () => {
  expect(topLevelObjects('a {"x": 1} b {"y": {"z": 2}} [{"w": 3}]')).toEqual([{ x: 1 }, { y: { z: 2 } }, { w: 3 }]);
  expect(topLevelObjects('no objects')).toEqual([]);
});
