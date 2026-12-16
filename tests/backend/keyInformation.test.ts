import { describe, expect, it } from 'vitest';
import { doc, FA, quoted, sentNames, setup, tag, val } from './aiKit';
import { agentFinds } from './reviewKit';

function largeRoom() {
  const credit = doc(1, 'Signed financing agreement.pdf', { summary: FA.summary });
  const recs = { d1: [...Array.from({ length: 104 }, (_, index) => doc(index + 2, `Room ${index}.pdf`)), credit] };
  return { recs, credit };
}

describe('deal key-information read', () => {
  it('creates a memory file in the conversation that reads the documents and returns the parties', async () => {
    const party = { role: 'Buyer', name: 'Cedar Holdings' };
    const fixture = setup((call) => call.files.length
      ? {
        tool: 'memory', command: 'create', path: '/memories/Financing', file_text: 'Closing depends on financing.',
      }
      : { parties: [{ ...party, sources: [quoted({ doc: FA.docId, page: 1 })] }] }, { d1: [FA] }, { talks: true });
    const input = { dealId: 'd1', memory: [] };

    const result = await fixture.ai.keyInformation!(input);

    expect(fixture.calls.map(sentNames)).toEqual([[FA.name], []]);
    const [opening, followUp] = fixture.calls;
    expect(opening.conversation).toBeDefined();
    expect(followUp.conversation).toBe(opening.conversation);
    expect(fixture.usage.find(({ run }) => run === 'keyinfo')?.calls).toContainEqual(
      expect.objectContaining({ kind: 'keyinfo', calls: 2, docs: 1 }),
    );
    expect(result).toEqual({
      ok: true, value: {
        sent: 1,
        parties: [{ ...party, sources: [quoted({ doc: FA.name, docId: FA.docId, loc: 'p. 1' })] }],
        changes: [{ topic: 'Financing', text: 'Closing depends on financing.' }],
        notes: [],
      },
    });
  });

  it('uses the check agent to pick evidence and returns cited parties without collapsing repeated roles', async () => {
    const { recs, credit } = largeRoom();
    const fixture = setup((call) => ({
      parties: [
        { role: 'Counterparty', name: 'Parties: A — Holdings',
          sources: [quoted({ doc: tag(call, credit), page: 1 })] },
        { role: 'Counterparty', name: 'Parties B', sources: [quoted({ doc: tag(call, credit), page: 2 })] },
      ],
    }), recs, { agent: agentFinds(recs, [[credit]]), talks: true });

    const memory = [{ topic: 'Price', text: 'Old price.\n' }];
    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', memory }));
    expect(fixture.calls.map((call) => [call.model, sentNames(call)])).toEqual([['standard', [credit.name]]]);
    expect(result).toEqual({
      sent: 1,
      changes: [],
      notes: [],
      parties: [
        { role: 'Counterparty', name: 'Parties: A — Holdings',
          sources: [quoted({ doc: credit.name, docId: credit.docId, loc: 'p. 1' })] },
        { role: 'Counterparty', name: 'Parties B',
          sources: [quoted({ doc: credit.name, docId: credit.docId, loc: 'p. 2' })] },
      ],
    });
    expect(fixture.calls[0].prompt).toContain('Target');
    expect(fixture.calls[0].prompt).not.toContain('Old price.');
    expect(fixture.calls[0].system).toContain('/memories');
  });

  it.each([{ operations: [] }, { details: 'Old shape' }])('refuses legacy fields %j', async (legacy) => {
    const fixture = setup(() => ({ parties: [], ...legacy }), { d1: [FA] }, { talks: true });
    const result = await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });

  it.each([{ reply: [] }, { reply: [{ parties: [] }] }])(
    'requires an object with a named parties list instead of $reply',
    async ({ reply }) => {
      const fixture = setup(() => reply, { d1: [FA] }, { talks: true });

      const result = await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] });

      expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    },
  );

  it('keeps uncited or invalidly cited proposals with reasons and leaves supported proposals intact', async () => {
    const fixture = setup((call) => ({
      parties: [
        { role: 'Sponsor', name: 'No citation', sources: [] },
        { role: 'Sponsor', name: 'Wrong page', sources: [quoted({ doc: tag(call, FA), page: FA.pages! + 1 })] },
        { role: 'Sponsor', name: 'Wrong document', sources: [quoted({ doc: 'doc_999', page: 1 })] },
        { role: 'Sponsor', name: 'No quote', sources: [{ doc: tag(call, FA), page: 1 }] },
        { role: 'Sponsor', name: 'Supported', sources: [quoted({ doc: tag(call, FA), page: 1 })] },
      ],
    }), { d1: [FA] }, { talks: true });

    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] }));
    expect(result.parties.slice(0, 4)).toEqual(
      ['No citation', 'Wrong page', 'Wrong document', 'No quote'].map((name) => ({
        role: 'Sponsor', name, sources: [], reason: expect.stringMatching(/source/i),
      })),
    );
    expect(result.parties[4]).toEqual({
      role: 'Sponsor', name: 'Supported', sources: [quoted({ doc: FA.name, docId: FA.docId, loc: 'p. 1' })],
    });
  });

  it('reports an unreadable reply as a failure after retrying it', async () => {
    const fixture = setup(() => 'unreadable', { d1: [FA] }, { talks: true });
    const result = await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(fixture.calls.map((call) => call.model)).toEqual(['standard', 'standard', 'standard']);
  });

  it('does not pass a Word citation when its quote is absent from the document text', async () => {
    const agreement = doc(1, 'Agreement.docx');
    const fixture = setup((call) => ({
      parties: [{ role: 'Sponsor', name: 'Not named', sources: [quoted({ doc: tag(call, agreement), page: 1 })] }],
    }), { d1: [agreement] }, { talks: true, pageText: async () => 'Nothing about the sponsor here.' });

    expect(val(await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] })).parties).toEqual([
      { role: 'Sponsor', name: 'Not named', sources: [], reason: expect.stringMatching(/source/i) },
    ]);
  });

  it('does not call the model for an empty data room', async () => {
    const fixture = setup(() => { throw new Error('Unexpected model call'); }, {});
    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', memory: [] }));
    expect(result).toEqual({ sent: 0, parties: [], changes: [], notes: [] });
    expect(fixture.calls).toEqual([]);
    expect(fixture.agentCalls).toEqual([]);
  });
});
