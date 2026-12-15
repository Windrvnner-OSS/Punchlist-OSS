import { describe, expect, it } from 'vitest';
import { doc, FA, quoted, sentNames, setup, tag, val } from './aiKit';
import { agentFinds } from './reviewKit';

const shown = [{ handle: 's1', heading: 'Price', text: 'Old price.\n' }];
const operations = [
  { action: 'add', heading: 'Financing', text: 'Closing is subject to financing.\n' },
  { action: 'replace', handle: 's1', text: 'New price.\n' },
];

function largeRoom() {
  const credit = doc(1, 'Signed financing agreement.pdf', { summary: FA.summary });
  const recs = { d1: [...Array.from({ length: 104 }, (_, index) => doc(index + 2, `Room ${index}.pdf`)), credit] };
  return { recs, credit };
}

describe('deal key-information read', () => {
  it('uses the check agent to pick evidence and returns cited parties without collapsing repeated roles', async () => {
    const { recs, credit } = largeRoom();
    const fixture = setup((call) => ({
      parties: [
        { role: 'Counterparty', name: 'Parties: A — Holdings',
          sources: [quoted({ doc: tag(call, credit), page: 1 })] },
        { role: 'Counterparty', name: 'Parties B', sources: [quoted({ doc: tag(call, credit), page: 2 })] },
      ],
      operations,
    }), recs, { agent: agentFinds(recs, [[credit]]) });

    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', shown: shown }));
    expect(fixture.calls.map((call) => [call.model, sentNames(call)])).toEqual([['standard', [credit.name]]]);
    expect(result).toEqual({
      sent: 1,
      operations: [
        { action: 'add', heading: 'Financing', text: 'Closing is subject to financing.\n' },
        { action: 'replace', handle: 's1', heading: 'Price', shown: 'Old price.\n', text: 'New price.\n' },
      ],
      parties: [
        { role: 'Counterparty', name: 'Parties: A — Holdings',
          sources: [quoted({ doc: credit.name, docId: credit.docId, loc: 'p. 1' })] },
        { role: 'Counterparty', name: 'Parties B',
          sources: [quoted({ doc: credit.name, docId: credit.docId, loc: 'p. 2' })] },
      ],
    });
    expect(fixture.calls[0].prompt).toContain('Target');
    expect(fixture.calls[0].prompt).toContain('[s1] Price');
    expect(fixture.calls[0].prompt).toContain('Old price.');
  });

  it('keeps an operation on a handle it was not shown as a named refusal, not a silent drop', async () => {
    const fixture = setup(() => ({ parties: [], operations: [{ action: 'remove', handle: 's9' }] }), { d1: [FA] });
    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', shown: shown }));
    expect(result.operations).toEqual([]);
    expect(result.refused).toEqual([expect.stringContaining('s9')]);
  });

  it('fails a reply that still has the old details text instead of operations', async () => {
    const fixture = setup(() => ({ parties: [], details: 'Old shape' }), { d1: [FA] });
    const result = await fixture.ai.keyInformation!({ dealId: 'd1', shown: [] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });

  it('keeps uncited or invalidly cited proposals with reasons and leaves supported proposals intact', async () => {
    const fixture = setup((call) => ({
      parties: [
        { role: 'Sponsor', name: 'No citation', sources: [] },
        { role: 'Sponsor', name: 'Wrong page', sources: [quoted({ doc: tag(call, FA), page: FA.pages! + 1 })] },
        { role: 'Sponsor', name: 'Wrong document', sources: [quoted({ doc: 'doc_999', page: 1 })] },
        { role: 'Sponsor', name: 'No quote', sources: [{ doc: tag(call, FA), page: 1 }] },
        { role: 'Sponsor', name: 'Supported', sources: [quoted({ doc: tag(call, FA), page: 1 })] },
      ],
      operations: [],
    }), { d1: [FA] });

    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', shown: [] }));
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
    const fixture = setup(() => 'unreadable', { d1: [FA] });
    const result = await fixture.ai.keyInformation!({ dealId: 'd1', shown: [] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(fixture.calls.map((call) => call.model)).toEqual(['standard', 'standard', 'standard']);
  });

  it('does not pass a Word citation when its quote is absent from the document text', async () => {
    const agreement = doc(1, 'Agreement.docx');
    const fixture = setup((call) => ({
      parties: [{ role: 'Sponsor', name: 'Not named', sources: [quoted({ doc: tag(call, agreement), page: 1 })] }],
      operations: [],
    }), { d1: [agreement] }, { pageText: async () => 'Nothing about the sponsor here.' });

    expect(val(await fixture.ai.keyInformation!({ dealId: 'd1', shown: [] })).parties).toEqual([
      { role: 'Sponsor', name: 'Not named', sources: [], reason: expect.stringMatching(/source/i) },
    ]);
  });

  it('does not call the model for an empty data room', async () => {
    const fixture = setup(() => { throw new Error('Unexpected model call'); }, {});
    const result = val(await fixture.ai.keyInformation!({ dealId: 'd1', shown: [] }));
    expect(result).toEqual({ sent: 0, parties: [], operations: [] });
    expect(fixture.calls).toEqual([]);
    expect(fixture.agentCalls).toEqual([]);
  });
});
