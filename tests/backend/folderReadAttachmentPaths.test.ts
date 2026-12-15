import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { markedAgainst } from './comparisonFixture';
import { describe, it, expect, vi } from 'vitest';
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import { ATTACHED } from '../../src/backend/roomPath';
import { namedUngiven } from './reviewKit';
import { ask, attached, clock, doc, setup } from './folderReadKit';
import { quoted } from './aiKit';
import { memRepo } from '../adapters/memRepo';

vi.setConfig(processDeadlines('testTimeout'));

describe('a file attached in the app, in a folder read (#1678)', () => {
  it('names an unavailable clean draft by handle in the batch prompt when its path is shared', async () => {
    const marked = doc('d1/office/marked.pdf', { folder: ATTACHED, name: 'SPA (blackline).pdf' });
    const clean = doc('d1/office/clean.pdf', { folder: ATTACHED, name: 'SPA.pdf' });
    Object.assign(marked, markedAgainst(clean));
    const other = doc('d1/laptop/other.pdf', { folder: ATTACHED, name: 'SPA.pdf' });
    const room = Array.from({ length: 2_000 }, (_, index) => doc(`Permits/Local permit ${index + 1}.pdf`));
    const recs = [marked, clean, other, ...room];
    const s = setup(recs, (_call, turn) => turn === 1
      ? { tool: 'folder', folder: 'Attachments' }
      : { text: 'Finished.', sources: [] }, {
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => recs,
        wanted: async (_deal, ids) => [marked, other]
          .filter((rec) => ids.includes(rec.docId))
          .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() })),
      }),
    });
    const answer = await s.ai.answer(ask('Review the attached draft marks'));
    expectOk(answer);
    expect(s.batches[0]?.prompt).toContain('Unavailable clean draft:');
    const entry = `BEGIN DOCUMENT TEXT ${clean.docId}\nAttachments/SPA.pdf\nEND DOCUMENT TEXT ${clean.docId}`;
    expect(s.batches[0]?.prompt).toContain(entry);
    expect(s.batches[0]?.prompt).not.toContain(`${marked.docId}: Attachments/`);
  });

  it.each([false, true])('accepts a listed handle in a fitted folder excerpt (home view: %s)', async (home) => {
    const name = 'Financing terms '.repeat(home ? 15 : 13).trim();
    const marked = doc('d1/office/marked.pdf', { folder: ATTACHED, name: `${name} (blackline).pdf` });
    const clean = doc('d1/office/clean.pdf', { folder: ATTACHED, name: `${name}.pdf` });
    Object.assign(marked, markedAgainst(clean));
    const copy = doc('d1/laptop/copy.pdf', { folder: ATTACHED, name: clean.name });
    const notice = doc('d1/office/notice.pdf', { folder: ATTACHED, name: 'Notice.pdf' });
    const records = [marked, clean, copy, notice];
    const dealId = 'd_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const wrongDealId = 'd_01HZX3K9Q4V7M2B5N8C1D6E0FZ';
    const handle = home ? `${dealId}/${clean.docId}` : clean.docId;
    const noticeHandle = home ? `${dealId}/${notice.docId}` : notice.docId;
    const wrong = `${wrongDealId}/${clean.docId}`;
    const mention = home ? `${handle}.` : `See the clean draft ${handle}.`;
    const reply = { text: `${mention} [^1]`, sources: [quoted({ doc: noticeHandle, page: 1 })] };
    const repo = memRepo(clock);
    if (home) {
      const data = {
        id: dealId, name: 'Financing', memory: [{ topic: 'terms', text: 'Earlier research.' }],
      };
      expectOk(await repo.transaction({
        writes: [{ kind: 'deal', id: dealId, data, expectedRev: null }],
        index: { dealId: '_', add: [{ kind: 'deal', id: dealId }] },
      }));
    }
    const s = setup(records, (call, turn) => turn === 1
      ? { tool: 'folder', folder: 'Attachments' }
      : turn === 2 && call.prompt.includes(mention) ? reply : { text: 'Finished.', sources: [] }, {
      repo,
      // Fit the fenced excerpt and citation with the chat instructions and deal listing.
      // Leave out the unavailable file's longer path so the excerpt is the only source of its handle.
      compactAt: home ? 2580 : 2782,
      reads: (_call, turn) => home && turn === 1
        ? { ...reply, text: reply.text.replace(handle, wrong) }
        : reply,
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        wanted: async (_deal, ids) => [marked, copy, notice]
          .filter((rec) => ids.includes(rec.docId))
          .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() })),
      }),
    });
    const input = ask('Review the attached draft marks');
    const answer = await s.ai.answer(home ? { ...input, dealId: undefined, dealIds: [dealId] } : input);
    if (home) {
      expect(s.batches.map((batch) => batch.prompt)).toContainEqual(
        expect.stringMatching(namedUngiven(wrong)),
      );
    }
    if (!home) expect(s.turns[1]?.prompt).toContain('1 more reason not shown.');
    expect(s.turns[1]?.prompt).toContain(mention);
    expect(s.turns[1]?.prompt).not.toContain(`(id: ${handle})`);
    expect(answer).toMatchObject({
      ok: true, value: { text: expect.stringContaining(mention), sources: [{ docId: notice.docId }] },
    });
  });

  it('lets a batch mention a qualified handle present in the question', async () => {
    const dealId = 'd_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const notice = attached();
    const elsewhere = doc('Elsewhere/Financing agreement.pdf');
    const handle = `${dealId}/${elsewhere.docId}`;
    const records = [notice];
    const s = setup(records, (_call, turn) => turn === 1
      ? { tool: 'folder', folder: 'Attachments' }
      : { text: 'Finished.', sources: [] }, {
      reads: (_call, turn) => turn === 1
        ? { text: `No changes to ${handle}. [^absent]`, sources: [] }
        : { text: 'No changes. [^absent]', sources: [] },
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        wanted: async () => [{ docId: notice.docId, name: notice.name, read: () => new Uint8Array() }],
      }),
    });
    const input = ask(`Do these files change ${handle}?`);
    const answer = await s.ai.answer({ ...input, dealId: undefined, dealIds: [dealId] });
    expectOk(answer);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]?.prompt).toContain(input.message);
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
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => recs,
        wanted: async (_deal, ids) => recs
          .filter((rec) => ids.includes(rec.docId) && (available || rec.docId !== away))
          .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() })),
      }),
    });
    const answer = await s.ai.answer(ask('Review the attachments folder'));
    expect(s.turns[1].prompt).toContain(`Unavailable files:\n- Attachments/SPA.pdf (id: ${away})`);
    expect(s.turns[2].prompt).toContain(`${away}: Attachments/SPA.pdf`);
    expectOk(answer);
  });

  it.each([
    { label: 'Attachments', room: 'Exhibits' },
    { label: 'Attachments (in the app)', room: 'Attachments' },
  ])('reads and cites the displayed path under $label', async ({ label, room }) => {
    const path = `${label}/Side letter.pdf`;
    const rec = attached();
    const s = setup([rec, doc(`${room}/Cover.pdf`)], (_c, turn) => {
      if (turn === 1) return { tool: 'read', docs: [path] };
      return { text: `See ${path}. [^1]`, sources: [{ doc: path, page: 1 }] };
    });
    const answer = await s.ai.answer(ask('What does the side letter say?'));
    expect(s.turns[1].prompt).toContain(path);
    expect(s.turns[1].prompt).not.toMatch(/@attachments|d1\/office/);
    expect(answer.ok && answer.value.text).toContain(path);
    expect(answer.ok && answer.value.sources.map((source) => source.docId)).toEqual([rec.docId]);
  });
});
