// @vitest-environment node
import { ask, deal, doc, FA, IM, LOCKUP_FLAG, MODEL, searchFor, setup, tag, TS, TWELVE, twelve, val } from './aiKit';
import { ATTACHED } from '../../src/backend/roomPath';
import { modelThreadSchema } from '../../src/ports/modelThread';
import { describe, it, expect } from 'vitest';
import { tooLong } from '../../src/backend/limits';

describe('answers', () => {
  it('can read an unavailable clean attachment by its shared-path handle', async () => {
    const attachment = (id: number, name: string, install: string) =>
      doc(id, name, { folder: ATTACHED, rel: `d1/${install}/file-${id}.pdf` });
    const blackline = attachment(220, 'SPA (blackline).pdf', 'office');
    const clean = attachment(221, 'SPA.pdf', 'office');
    const recs = [blackline, clean, attachment(222, 'SPA.pdf', 'laptop')];
    let available = false;
    const s = setup(() => ({ text: '', sources: [] }), { d1: recs }, {
      docs: {
        records: () => recs,
        attachedRoom: () => 'Attachments',
        wanted: async (_deal, ids) => recs
          .filter((record) => ids.includes(record.docId) && (available || record !== clean))
          .map((record) => ({ docId: record.docId, name: record.name, read: () => new Uint8Array() })),
      },
      turn: (call, turn) => {
        if (turn === 1) {
          available = true;
          const handle = /clean draft is Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return { text: 'Finished.', sources: [] };
      },
    });
    const answer = await s.ai.answer(ask('Read the marked changes', {
      attachments: [{ doc: blackline.name, docId: blackline.docId }],
    }));
    expect(s.turns[0].prompt).toContain(`its clean draft is Attachments/SPA.pdf (id: ${clean.docId})`);
    expect(s.turns[0].prompt).not.toContain(`${clean.docId}: Attachments/SPA.pdf`);
    expect(s.turns[1].prompt).toContain(`${clean.docId}: Attachments/SPA.pdf`);
    expect(answer.ok).toBe(true);
  });

  it('retries a shared attachment path by handle after search halves its page', async () => {
    const records = ['office', 'laptop'].map((install, index) =>
      doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
    const s = setup((call) => {
      if (call.files.length > 1) throw tooLong('one document per call');
      return { text: '', sources: [] };
    }, { d1: records }, {
      turn: (call, turn) => {
        if (turn === 1) return searchFor('SPA');
        if (turn === 2) {
          const handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return { text: 'Finished.', sources: [] };
      },
    });
    const answer = await s.ai.answer(ask('What does the SPA say?'));
    expect(s.calls.slice(0, 2).map((call) => call.files.length)).toEqual([2, 1]);
    const opened = tag(s.calls[1], records[0]);
    const unread = records.find((record) => record.docId !== opened)!;
    expect(s.turns[1].prompt).toContain(`Attachments/SPA.pdf (id: ${unread.docId})`);
    expect(s.turns[2].prompt).toContain(`${unread.docId}: Attachments/SPA.pdf`);
    expect(s.turns[2].files).toHaveLength(1);
    expect(answer.ok).toBe(true);
  });
});

describe('a kept conversation', () => {
  it.each(['inline', 'native'] as const)('reuses an unread attachment handle on the next question in %s mode',
    async (toolCalls) => {
      const records = ['office', 'laptop'].map((install, index) =>
        doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
      let handle: string | undefined;
      const s = setup((call) => {
        if (call.files.length > 1) throw tooLong('one document per call');
        return { text: '', sources: [] };
      }, { d1: records }, {
        talks: true,
        toolCalls,
        turn: (call, turn) => {
          if (turn === 1) return searchFor('SPA');
          if (turn === 2) {
            handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
            return { text: 'One attachment remains unread.', sources: [] };
          }
          if (call.prompt.includes(`${handle}: Attachments/SPA.pdf`)) {
            return { text: 'I read the other attachment. [1]', sources: [{ doc: handle, page: 1 }] };
          }
          return { tool: 'read', docs: [handle] };
        },
      });
      const one = val(await s.ai.answer(ask('What does the SPA say?')));
      expect(s.calls.slice(0, 2).map((call) => call.files.length)).toEqual([2, 1]);
      expect(handle).toMatch(/^doc_/);
      const thread = modelThreadSchema.parse(one.thread);
      expect(thread.opened.map((doc) => doc.docId)).not.toContain(handle);
      const reply = await s.ai.answer(ask('Now read the other attachment.', { thread }));
      expect(s.turns.slice(2).some((call) => call.prompt.includes('which you were not given'))).toBe(false);
      const two = val(reply);
      expect(two.thread!.id).toBe(thread.id);
      expect(two.sources.map((source) => source.docId)).toEqual([handle]);
    });
});

describe('when something changes', () => {
  it('lists arrivals and their attached files by the same displayed path', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const s = setup(twelve(), recs, {
      flags: LOCKUP_FLAG, checklist: () => TWELVE,
      describes: true, affects: () => ({ affected: [], descriptions: [] }),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const rec = doc(52, 'Side letter.pdf', { folder: ATTACHED, rel: 'd1/arrivals-install/letter.pdf' });
    recs.d1.push(rec);
    val(await s.ai.firstPass('d1'));
    const prompt = s.affectCalls[0].prompt;
    expect(prompt.match(/Attachments\/Side letter\.pdf/g)).toHaveLength(2);
    expect(prompt).not.toMatch(/@attachments|d1\/arrivals-install/);
  });
});
