// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import { ask, attached, doc, setup } from './folderReadKit';

describe('a file attached in the app, in a folder read (#1678)', () => {
  it('names an unavailable clean draft by handle in the batch prompt when its path is shared', async () => {
    const marked = doc('d1/office/marked.pdf', { folder: ATTACHED, name: 'SPA (blackline).pdf' });
    const clean = doc('d1/office/clean.pdf', { folder: ATTACHED, name: 'SPA.pdf' });
    const other = doc('d1/laptop/other.pdf', { folder: ATTACHED, name: 'SPA.pdf' });
    const room = Array.from({ length: 2_000 }, (_, index) => doc(`Permits/Local permit ${index + 1}.pdf`));
    const recs = [marked, clean, other, ...room];
    const s = setup(recs, (_call, turn) => turn === 1
      ? { tool: 'folder', folder: 'Attachments' }
      : { text: 'Finished.', sources: [] }, {
      docs: {
        attachedRoom: () => 'Attachments',
        records: () => recs,
        wanted: async (_deal, ids) => [marked, other]
          .filter((rec) => ids.includes(rec.docId))
          .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() })),
      },
    });
    const answer = await s.ai.answer(ask('Review the attached draft marks'));
    expect(answer.ok).toBe(true);
    expect(s.batches[0]?.prompt).toContain(`its clean draft is Attachments/SPA.pdf (id: ${clean.docId})`);
  });

  it('retries an unavailable attachment by handle when its displayed path is shared', async () => {
    const recs = ['office', 'laptop'].map((install) =>
      doc(`d1/${install}/file.pdf`, { folder: ATTACHED, name: 'SPA.pdf' }));
    const away = recs[1].docId;
    let available = false;
    const s = setup(recs, (call, turn) => {
      if (turn === 1) return { tool: 'folder', folder: 'Attachments' };
      if (turn === 2) {
        available = true;
        const handle = /Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
        return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
      }
      return { text: 'Finished.', sources: [] };
    }, {
      docs: {
        attachedRoom: () => 'Attachments',
        records: () => recs,
        wanted: async (_deal, ids) => recs
          .filter((rec) => ids.includes(rec.docId) && (available || rec.docId !== away))
          .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() })),
      },
    });
    const answer = await s.ai.answer(ask('Review the attachments folder'));
    expect(s.turns[1].prompt).toContain(`Unavailable files:\n- Attachments/SPA.pdf (id: ${away})`);
    expect(s.turns[2].prompt).toContain(`${away}: Attachments/SPA.pdf`);
    expect(answer.ok).toBe(true);
  });

  it.each([
    { label: 'Attachments', room: 'Exhibits' },
    { label: 'Attachments (in the app)', room: 'Attachments' },
  ])('reads and cites the displayed path under $label', async ({ label, room }) => {
    const path = `${label}/Side letter.pdf`;
    const rec = attached();
    const s = setup([rec, doc(`${room}/Cover.pdf`)], (_c, turn) => {
      if (turn === 1) return { tool: 'read', docs: [path] };
      return { text: `See ${path}. [1]`, sources: [{ doc: path, page: 1 }] };
    });
    const answer = await s.ai.answer(ask('What does the side letter say?'));
    expect(s.turns[1].prompt).toContain(path);
    expect(s.turns[1].prompt).not.toMatch(/@attachments|d1\/office/);
    expect(answer.ok && answer.value.text).toContain(path);
    expect(answer.ok && answer.value.sources.map((source) => source.docId)).toEqual([rec.docId]);
  });
});
