// @vitest-environment node
// A tool call whose arguments cannot be read is told to the model, never run as a call with no arguments.
import { describe, expect, it } from 'vitest';
import { StandInService, replyOfCall, toolCall, type Conversed, type ConverseInput } from '../../src/backend/service';
import { ToolFailures } from '../../src/backend/agentFailures';
import { fenced } from './fence';
import { answerOn } from './connectorAgentKit';

describe('toolCall reads a call’s arguments', () => {
  it.each([
    ['an object as given', { query: 'x' }, { query: 'x' }],
    ['JSON text', '{"query":"x"}', { query: 'x' }],
    ['empty text, a tool with no arguments', '', {}],
    ['blank text', '  ', {}],
    ['none sent', undefined, {}],
    ['null', null, {}],
  ])('%s', (_name, raw, args) => {
    expect(toolCall('c1', 'brief', raw)).toEqual({ id: 'c1', name: 'brief', args });
  });

  it.each([
    ['cut-off JSON', '{"query":', '{"query":'],
    ['a list', '[1]', '[1]'],
    ['a number', '7', '7'],
    ['a list as given', [1], '[1]'],
  ])('%s is unreadable, not no arguments, and keeps what was sent', (_name, raw, sent) => {
    expect(toolCall('c1', 'search', raw)).toEqual({ id: 'c1', name: 'search', args: {}, unreadable: sent });
  });

  it('tells two different unreadable calls to one tool apart', () => {
    const one = replyOfCall(toolCall('c1', 'search', '{"query":"credit"'));
    const other = replyOfCall(toolCall('c2', 'search', '{"query":"lock-up"'));
    const failures = new ToolFailures();
    expect(failures.refused(String(one.tool), one)).toBe(false);
    expect(failures.refused(String(other.tool), other)).toBe(false);
    expect(failures.refused(String(one.tool), one)).toBe(true);
  });
});

describe('the chat tells the model its arguments could not be read', () => {
  /** a service whose model calls search with arguments that cannot be read, then answers once told */
  function service(inputs: ConverseInput[], answers: string[]) {
    const svc = new StandInService(async () => '{"text": [], "sources": []}');
    svc.converse = async (input: ConverseInput): Promise<Conversed> => {
      inputs.push(input);
      const told = inputs.length > 1;
      const call = told
        ? { id: 'c2', name: 'answer', args: { text: [[{ sentence: answers[0], absent: true }]], sources: [] } }
        : { id: 'c1', name: input.tools?.[0]?.name ?? 'search', args: {}, unreadable: '{cut' };
      return { text: '', conversation: 'k1', calls: [call] };
    };
    return svc;
  }

  it.each(['native', 'hybrid'] as const)('in %s mode, and goes on to an answer', async (mode) => {
    const inputs: ConverseInput[] = [];
    const answered = await answerOn(service(inputs, ['Done.']), mode);
    expect(answered.ok && answered.value.text).toBe('Done. [^absent]');
    const told = mode === 'native' ? inputs[1].results![0].text : inputs[1].prompt;
    expect(told).toContain('could not be read');
    expect(told).toMatch(fenced('search'));
  });
});
