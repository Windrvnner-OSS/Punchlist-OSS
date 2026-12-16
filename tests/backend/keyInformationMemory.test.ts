import { describe, expect, it } from 'vitest';
import type { Deal } from '../../src/domain/model';
import { FA, setup, val } from './aiKit';

describe('key-information memory tools', () => {
  it('replaces a passage in an existing file', async () => {
    const fixture = setup((call) => call.files.length
      ? {
        tool: 'memory', command: 'str_replace', path: '/memories/Price', old_str: 'unconfirmed', new_str: 'confirmed',
      }
      : { parties: [] }, { d1: [FA] }, { talks: true });
    const memory = [{ topic: 'Price', text: 'Purchase price is unconfirmed.\n' }];

    const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory }));

    expect(result.changes).toEqual([{ topic: 'Price', text: 'Purchase price is confirmed.\n' }]);
  });

  it('lets the model correct a tool error in the same document conversation', async () => {
    const fixture = setup((call, turn) => {
      if (turn === 1) return { tool: 'memory', command: 'view', path: '/memories/Financing' };
      if (call.prompt.startsWith('Error:')) {
        return { tool: 'memory', command: 'create', path: '/memories/Financing', file_text: 'The loan is secured.' };
      }
      return { parties: [] };
    }, { d1: [FA] }, { talks: true });

    const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] }));

    expect(result.changes).toEqual([{ topic: 'Financing', text: 'The loan is secured.' }]);
    expect(fixture.calls).toHaveLength(3);
    expect(new Set(fixture.calls.map(({ conversation }) => conversation)).size).toBe(1);
  });

  it('keeps both writes when the model issues two commands together', async () => {
    const fixture = setup((call) => call.files.length
      ? [
        { tool: 'memory', command: 'create', path: '/memories/Financing', file_text: 'Secured loan.' },
        { tool: 'memory', command: 'create', path: '/memories/Conditions', file_text: 'Regulatory approval required.' },
      ]
      : { parties: [] }, { d1: [FA] }, { talks: true });

    const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] }));

    expect(result.changes).toEqual([
      { topic: 'Conditions', text: 'Regulatory approval required.' },
      { topic: 'Financing', text: 'Secured loan.' },
    ]);
    expect(fixture.calls).toHaveLength(2);
    expect(fixture.calls[1].prompt).toContain('/memories/Financing');
    expect(fixture.calls[1].prompt).toContain('/memories/Conditions');
  });

  it('carries an acknowledged memory edit into a key-information retry', async () => {
    const path = '/memories/Price';
    let retryView = '';
    const fixture = setup((call, turn) => {
      if (turn === 1) return { tool: 'memory', command: 'create', path, file_text: '£5 million' };
      if (turn === 2) throw Object.assign(new Error('Provider temporarily unavailable'), { status: 503 });
      if (call.files.length) return { tool: 'memory', command: 'view', path };
      retryView = call.prompt;
      return { parties: [] };
    }, { d1: [FA] }, { talks: true });

    const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] }));

    expect(retryView).toContain('£5 million');
    expect(result.changes).toEqual([{ topic: 'Price', text: '£5 million' }]);
  });

  it('discards file writes from a refused attempt that is retried', async () => {
    const fixture = setup((call, turn) => {
      if (turn === 1) return { tool: 'memory', command: 'create', path: '/memories/Price', file_text: 'Unverified' };
      if (turn === 2) return { parties: [], operations: [] };
      if (call.files.length) {
        return { tool: 'memory', command: 'create', path: '/memories/Price', file_text: 'Verified' };
      }
      return { parties: [] };
    }, { d1: [FA] }, { talks: true });

    const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] }));

    expect(result.changes).toEqual([{ topic: 'Price', text: 'Verified' }]);
  });

  it('ends a tool-only lookup at the configured turn limit and keeps its acknowledged writes', async () => {
    const fixture = setup((_call, turn) => {
      if (turn === 1) {
        return { tool: 'memory', command: 'create', path: '/memories/Price', file_text: '£5 million' };
      }
      // Bound the stand-in independently so a regression fails an assertion without hanging the suite.
      if (turn > 3) return { parties: [] };
      return { tool: 'memory', command: 'view', path: '/memories/Price' };
    }, { d1: [FA] }, { talks: true, turns: 3 });

    expect(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] })).toMatchObject({
      ok: false, error: {
        cause: expect.stringContaining('The turn limit was reached during a memory call.'),
        agentMemory: { memory: [{ topic: 'Price', text: '£5 million' }] },
      },
    });
    expect(fixture.calls).toHaveLength(3);
    expect(fixture.calls[1].prompt).toContain('Price');
  });

  it('keeps forty topics at the same size over ten successive lookups that update existing files', async () => {
    const memory: Deal['memory'] = Array.from({ length: 40 }, (_, index) => ({
      topic: `Topic ${index}`, text: 'Term is unconfirmed.\n',
    }));
    let lookup = 0;
    const fixture = setup((call, turn) => {
      const path = `/memories/Topic ${lookup}`;
      if (call.files.length) return { tool: 'memory', command: 'view', path };
      if (turn % 3 === 2 && call.prompt.includes('Term is unconfirmed.')) {
        return { tool: 'memory', command: 'str_replace', path, old_str: 'unconfirmed', new_str: 'established' };
      }
      return { parties: [] };
    }, { d1: [FA] }, { talks: true });

    for (; lookup < 10; lookup++) {
      const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory }));
      expect(result.changes).toEqual([{ topic: `Topic ${lookup}`, text: 'Term is established.\n' }]);
      memory[lookup].text = result.changes[0].text!;
      expect(memory).toHaveLength(40);
      expect(memory.reduce((bytes, item) => bytes + Buffer.byteLength(item.text), 0)).toBe(840);
    }
  });
});
