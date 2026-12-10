import { describe, expect, it } from 'vitest';
import { outputResponseCitations } from '../../src/app/outputCitationPresence';

// #417: removing a marker for an unavailable source keeps the words around it apart.
describe('output response citations after a source is gone', () => {
  const store = {
    services: { docs: { confirmPresent: async () => ({ present: ['b'], missing: [{ docId: 'a', reason: 'gone' }] }) } },
  };
  const ask = (response: string) => ({
    id: 'q', response,
    provenance: { origin: 'ai', sources: [{ docId: 'a' }, { docId: 'b' }] },
  });

  it('keeps the separator when text follows the removed marker', async () => {
    const out = await outputResponseCitations(store as never, 'd', [ask('It is not [1]required here [2].') as never]);
    expect(out.get('q')).toBe('It is not required here [1].');
  });

  it('drops the space before a removed marker at the end of a clause', async () => {
    const out = await outputResponseCitations(store as never, 'd', [ask('It is required [1]. Yes [2].') as never]);
    expect(out.get('q')).toBe('It is required. Yes [1].');
  });

  it('drops the space before a removed marker followed by closing punctuation', async () => {
    const out = await outputResponseCitations(store as never, 'd', [ask('Yes [1]: see (note [1]) end [2]') as never]);
    expect(out.get('q')).toBe('Yes: see (note) end [1]');
  });
});
