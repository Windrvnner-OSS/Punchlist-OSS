// @vitest-environment node
import { cleanFamilyDecision } from '../../src/backend/familySettlement';
import { markedAgainst } from './comparisonFixture';
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import { ask, deal, doc, FA, IM, LOCKUP_FLAG, MODEL, searchFor, setup, tag, TS, TWELVE, twelve, val } from './aiKit';
import { ATTACHED } from '../../src/backend/roomPath';
import { modelThreadSchema } from '../../src/ports/modelThread';
import { describe, it, expect } from 'vitest';
import { tooLong } from '../../src/backend/limits';
import { absentReply, quotedPage } from './citedReplyKit';
import { itemsIn, sentNames } from './reviewKit';

describe('answers', () => {
  const states = ['gone', 'closed', 'unsighted', 'unavailable', 'Word fails', 'closed and PDF fails', 'original'];
  it.each(states)('resolves comparison sides with two renditions (%s)', async (state) => {
    const word = doc(220, 'a.docx');
    const pdf = doc(221, 'b.pdf');
    const clean = doc(222, 'c.pdf');
    const comparison = doc(223, 'd.pdf');
    const original = state === 'original';
    const failed = state === 'closed and PDF fails';
    const gone = original || state === 'gone';
    const versions = [[word.docId, pdf.docId]];
    if (original) versions.push([clean.docId]);
    Object.assign(comparison, original ? markedAgainst(clean, word) : markedAgainst(word));
    Object.assign(pdf, { decision: cleanFamilyDecision(versions, original ? clean.docId : word.docId) });
    const available = original ? [comparison, clean, pdf] : [comparison, pdf];
    const records = gone ? available : [...available, word];
    const session = setup(() => absentReply('Finished.'), { d1: records }, {
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        goneRecords: () => gone ? [word] : [],
        shut: (_deal, ids) => (failed || state === 'closed') && ids.includes(word.docId)
          ? new Map([[word.docId, 'room']]) : new Map(),
        sightedForModel: (_deal, ids) => new Set(ids.filter((id) => state !== 'unsighted' || id !== word.docId)),
        wanted: async (_deal, ids) => available.filter((rec) => ids.includes(rec.docId) && !(failed && rec === pdf))
          .map(({ docId, name }) => ({ docId, name, read: () => new Uint8Array() })),
      }),
      turn: () => absentReply('Finished.'),
    });
    const named = original || state === 'unavailable' ? available : [comparison];
    const result = await session.ai.answer(ask('Read the changes', {
      attachments: named.map(({ name, docId }) => ({ doc: name, docId })),
    }));
    expectOk(result);
    const { prompt, files } = session.turns[0];
    if (failed) {
      expect(prompt).toContain('Comparison not read:');
      expect(prompt.split('Unavailable clean draft:')[1]).toContain('vdr/b.pdf');
      expect(prompt).not.toContain('vdr/a.docx');
      return;
    }
    expect(prompt).not.toContain('Comparison not read:');
    expect(prompt).toContain('Full comparison');
    expect(prompt).toContain('its clean draft is ' + (original ? clean : pdf).docId);
    const listing = prompt.split('Given to you whole with this message:')[1];
    const order = original ? ['vdr/b.pdf', 'vdr/c.pdf', 'vdr/d.pdf'] : ['vdr/b.pdf', 'vdr/d.pdf'];
    expect(listing.match(/vdr\/\w\.pdf/g)?.slice(0, order.length)).toEqual(order);
    expect(files).toHaveLength(order.length);
  });

  it('loads the other original rendition for comparison-backed context', async () => {
    const word = doc(220, 'a.docx');
    const pdf = doc(221, 'b.pdf');
    const marked = doc(223, 'd.pdf');
    const decision = cleanFamilyDecision([[word.docId, pdf.docId], [marked.docId]], marked.docId);
    Object.assign(decision.versions[1], { backing: { scope: 'full', original: word.docId } });
    Object.assign(marked, { decision }, markedAgainst(undefined, word));
    const records = [word, pdf, marked];
    const session = setup(() => absentReply('Finished.'), { d1: records }, {
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        wanted: async (_deal, ids) => [pdf, marked].filter((rec) => ids.includes(rec.docId))
          .map(({ docId, name }) => ({ docId, name, read: () => new Uint8Array() })),
      }),
      turn: () => absentReply('Finished.'),
    });
    expectOk(await session.ai.answer(ask('Read the changes', {
      attachments: [{ doc: marked.name, docId: marked.docId }],
    })));
    expect(session.turns[0].prompt).toContain('Original context: ' + pdf.docId);
  });

  it.each([
    { readClean: true, action: 'read' },
    { readClean: false, action: 'mention' },
  ])('can $action an unavailable clean attachment by its shared-path handle', async ({ readClean }) => {
    const attachment = (id: number, name: string, install: string) =>
      doc(id, name, { folder: ATTACHED, rel: `d1/${install}/file-${id}.pdf` });
    const blackline = attachment(220, 'SPA (blackline).pdf', 'office');
    const clean = attachment(221, 'SPA.pdf', 'office');
    Object.assign(blackline, markedAgainst(clean));
    const recs = [blackline, clean, attachment(222, 'SPA.pdf', 'laptop')];
    let available = false;
    const missing = `The clean draft ${clean.docId} is unavailable.`;
    const s = setup(() => ({ text: '', sources: [] }), { d1: recs }, {
      docs: withEvidenceDocs({
        records: () => recs,
        attachedRoom: () => 'Attachments',
        wanted: async (_deal, ids) => recs
          .filter((record) => ids.includes(record.docId) && (available || record !== clean))
          .map((record) => ({ docId: record.docId, name: record.name, read: () => new Uint8Array() })),
      }),
      turn: (call, turn) => {
        if (!readClean) return absentReply(missing);
        if (turn === 1) {
          available = true;
          const notice = call.prompt.split('Unavailable clean draft:')[1];
          const handle = /^BEGIN DOCUMENT TEXT (\S+)\nAttachments\/SPA\.pdf$/m.exec(notice ?? '')?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return { text: 'The clean draft confirms signing. [^1]', sources: [quotedPage(clean.docId, 1,
          'Signed and dated.')] };
      },
    });
    const answer = await s.ai.answer(ask('Read the marked changes', {
      attachments: [{ doc: blackline.name, docId: blackline.docId }],
    }));
    expect(s.turns[0].prompt).toContain('Comparison not read:');
    const entry = `BEGIN DOCUMENT TEXT ${clean.docId}\nAttachments/SPA.pdf\nEND DOCUMENT TEXT ${clean.docId}`;
    expect(s.turns[0].prompt).toContain(entry);
    expect(s.turns[0].prompt).not.toContain('(id:');
    expect(s.turns[0].prompt).not.toContain('they are attached to this message.');
    expect(s.turns[0].prompt).not.toContain(`${blackline.docId}: Attachments/`);
    expect(s.turns[0].prompt).not.toContain(`${clean.docId}: Attachments/SPA.pdf`);
    if (readClean) {
      expect(s.turns[1].prompt).toContain(`${clean.docId}: Attachments/SPA.pdf`);
      expect(val(answer).sources.map((source) => source.docId)).toEqual([clean.docId]);
    } else {
      expect(val(answer).text).toBe(`${absentReply(missing).text}\n\nExplicit documents not read: ${blackline.name}`);
    }
  });

  it('retries a shared attachment path by handle after search halves its page', async () => {
    const records = ['office', 'laptop'].map((install, index) =>
      doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
    const s = setup((call) => {
      if (call.files.length > 1 || call.prompt.includes(`${records[1].docId}: Attachments/SPA.pdf`)) {
        throw tooLong('search context limit');
      }
      return { text: '', sources: [] };
    }, { d1: records }, {
      turn: (call, turn) => {
        if (turn === 1) return searchFor('SPA');
        if (turn === 2) {
          const handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return absentReply('Finished.');
      },
    });
    const answer = await s.ai.answer(ask('What does the SPA say?'));
    expect(s.calls.map((call) => call.files.length)).toEqual([2, 1, 1]);
    const opened = tag(s.calls[1], records[0]);
    const unread = records.find((record) => record.docId !== opened)!;
    expect(s.turns[1].prompt).toContain(`Attachments/SPA.pdf (id: ${unread.docId})`);
    expect(s.turns[2].prompt).toContain(`${unread.docId}: Attachments/SPA.pdf`);
    expect(s.turns[2].files).toHaveLength(1);
    expectOk(answer);
  });
});

describe('a kept conversation', () => {
  it('returns no listed handles when none were shown', async () => {
    const s = setup(() => absentReply('Ready.'), {}, {
      talks: true,
      turn: () => absentReply('Ready.'),
    });
    const answer = val(await s.ai.answer(ask('Is the room ready?')));
    expect(answer.thread).toBeDefined();
    expect(answer.thread).not.toHaveProperty('listedHandles');
  });

  it.each(['inline', 'native'] as const)('reuses an unread attachment handle on the next question in %s mode',
    async (toolCalls) => {
      const records = ['office', 'laptop'].map((install, index) =>
        doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
      let handle: string | undefined;
      const s = setup((call) => {
        if (call.files.length > 1 || call.prompt.includes(`${records[1].docId}: Attachments/SPA.pdf`)) {
          throw tooLong('search context limit');
        }
        return { text: '', sources: [] };
      }, { d1: records }, {
        talks: true,
        toolCalls,
        turn: (call, turn) => {
          if (turn === 1) return searchFor('SPA');
          if (turn === 2) {
            handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
            return absentReply(`The attachment ${handle} remains unread.`);
          }
          if (handle && call.prompt.includes(`${handle}: Attachments/SPA.pdf`)) {
            return { text: 'I read the other attachment. [^1]', sources: [quotedPage(handle, 1, 'Signed and dated.')] };
          }
          return { tool: 'read', docs: [handle] };
        },
      });
      const one = val(await s.ai.answer(ask('What does the SPA say?')));
      expect(s.calls.map((call) => call.files.length)).toEqual([2, 1, 1]);
      expect(handle).toMatch(/^doc_/);
      expect(one.text).toBe(`The attachment ${handle} remains unread. [^absent]`);
      expect(one.thread?.listedHandles).toEqual([handle]);
      const thread = modelThreadSchema.parse(one.thread);
      expect(thread.opened.map((doc) => doc.docId)).not.toContain(handle);
      const reply = await s.ai.answer(ask('Now read the other attachment.', { thread }));
      expect(s.turns.slice(2).some((call) => call.prompt.includes('which you were not given'))).toBe(false);
      const two = val(reply);
      expect(two.thread!.id).toBe(thread.id);
      expect(two.sources.map((source) => source.docId)).toEqual([handle]);
    });
});

describe('draft answers', () => {
  it.each([
    { citeClean: false, outcome: 'accepts a mention of' },
    { citeClean: true, outcome: 'rejects a citation of' },
  ])('$outcome an unavailable clean draft with a shown handle', async ({ citeClean }) => {
    const marked = doc(220, 'SPA (blackline).pdf', { folder: ATTACHED, rel: 'd1/office/marked.pdf' });
    const clean = doc(221, 'SPA.pdf', { folder: ATTACHED, rel: 'd1/office/clean.pdf' });
    Object.assign(marked, markedAgainst(clean));
    const other = doc(222, 'SPA.pdf', { folder: ATTACHED, rel: 'd1/laptop/other.pdf' });
    const source = doc(223, 'Execution notice.pdf');
    const permits = Array.from({ length: 2_000 }, (_, index) => doc(300 + index, `Local permit ${index + 1}.pdf`));
    const records = [marked, clean, other, source, ...permits];
    const text = `The execution notice confirms signing. [^1] The clean draft ${clean
      .docId} was unavailable. [^absent]`;
    const s = setup(() => ({
      status: 'found', text, sources: [quotedPage(citeClean ? clean.docId : source.docId, 1, 'Signed and dated.')],
    }), { d1: records }, {
      agent: (call) => /This is turn 1 of/.test(call.prompt)
        ? { tool: 'read', docs: ['Attachments/SPA (blackline).pdf', 'vdr/Execution notice.pdf'] }
        : { items: [] },
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        wanted: async (_deal, ids) => [marked, other, source]
          .filter((record) => ids.includes(record.docId))
          .map((record) => ({ docId: record.docId, name: record.name, read: () => new Uint8Array() })),
      }),
    });
    const answer = await s.ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: 'What did the draft show?' });
    expect(s.calls[0]?.prompt).toContain(`its clean draft is Attachments/SPA.pdf (id: ${clean.docId})`);
    if (citeClean) {
      expect(answer).toMatchObject({ ok: false });
    } else {
      expect(answer).toMatchObject({ ok: true, value: { status: 'found', sources: [{ docId: source.docId }] } });
    }
  });
});

describe('direct checklist reads', () => {
  it('names the unavailable clean draft and withholds the dependent standard check', async () => {
    const marked = doc(220, 'SPA (blackline).pdf', { folder: ATTACHED, rel: 'd1/office/marked.pdf' });
    const clean = doc(221, 'SPA.pdf', { folder: ATTACHED, rel: 'd1/office/clean.pdf' });
    Object.assign(marked, markedAgainst(clean));
    const copy = doc(222, 'SPA.pdf', { folder: ATTACHED, rel: 'd1/laptop/copy.pdf' });
    const notice = doc(223, 'Execution notice.pdf');
    const records = [marked, clean, copy, notice];
    const item = { id: 'i1', text: 'The execution notice confirms signing' };
    const sources = [marked, notice].map((record) => quotedPage(record.docId, 1, 'Signed and dated.'));
    const s = setup((call) => ({
      items: itemsIn(call).map(({ tag }) => ({
        id: tag, result: 'ok', where: sources, need: `The clean draft ${clean.docId} is unavailable.`,
      })),
    }), { d1: records }, {
      checklist: () => ({ broad: [item], product: [], sector: [] }),
      agent: (call) => /This is turn 1 of/.test(call.prompt)
        ? { tool: 'read', docs: ['Attachments/SPA (blackline).pdf', 'vdr/Execution notice.pdf'] }
        : { items: [{ id: item.id, result: 'ok', where: sources }] },
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => records,
        confirmPresent: async (_deal, ids) => ({
          present: ids.filter((id) => id !== clean.docId),
          missing: ids.filter((id) => id === clean.docId).map((docId) => ({
            docId, reason: `${clean.name} is not available on this PC.`,
          })),
        }),
        wanted: async (_deal, ids) => [marked, copy, notice]
          .filter((record) => ids.includes(record.docId))
          .map((record) => ({ docId: record.docId, name: record.name, read: () => new Uint8Array() })),
      }),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(s.calls.map(sentNames)).toEqual(Array.from(s.calls, () => [notice.name]));
    expect(s.calls.length).toBeGreaterThan(0);
    const [checked] = val(await s.ai.checklist('d1'));
    expect(checked).toMatchObject({ result: 'unsettled', why: expect.stringContaining(clean.name) });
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
    await s.ai.settled();
    const rec = doc(52, 'Side letter.pdf', { folder: ATTACHED, rel: 'd1/arrivals-install/letter.pdf' });
    recs.d1.push(rec);
    val(await s.ai.firstPass('d1'));
    const prompt = s.affectCalls[0].prompt;
    expect(prompt.match(/Attachments\/Side letter\.pdf/g)).toHaveLength(2);
    expect(prompt).not.toMatch(/@attachments|d1\/arrivals-install/);
  });
});
