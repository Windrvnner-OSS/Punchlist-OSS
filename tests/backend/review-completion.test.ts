// @vitest-environment node
import { plantChecks } from './checkFixtures';
import { describe, it, expect } from 'vitest';
import { setup, doc, val, ask, deal, finding, question, sentNames, itemsIn, recordsIn, Mem, checkLines, agentReads,
  type Call, OK,
  nth, heardAs } from './reviewKit';
import type { Finding } from '../../src/domain/model';
import type { DocRecord } from '../../src/backend/documents';
import { tokenHolder } from '../../src/backend/signInToken';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'borrower', 'lender'] });
const TS = doc(2, 'Term sheet.pdf', { pages: 12, words: ['term', 'sheet', 'margin'] });
const IM = doc(3, 'Information memorandum.pdf', { words: ['project', 'capacity', 'sponsor'] });
const room = () => ({ d1: [FA, TS, IM] });
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, text: `Checklist point ${i + 1} about the credit agreement` }));
const list = (n: number) => () => ({ broad: items(n), product: [], sector: [] });
const okAll = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

// Each test here is a defect that was reproduced, then fixed, now asserting the behavior that fixes it.
describe('what is recorded and shown as checked', () => {
  it('reports only folder read, file and copy counts', async () => {
    const shared = new Mem();
    const records = [
      ...Array.from({ length: 300 }, (_, index) => doc(index + 1, `Facility drawdown notice ${index + 1}.pdf`)),
      ...Array.from({ length: 300 }, (_, index) =>
        doc(index + 301, `Construction monitoring report ${index + 1}.pdf`, { folder: 'reports' })),
    ];
    records[0].copies = [{ folder: 'reports', rel: 'Facility notice copy.pdf', name: 'Facility notice copy.pdf' }];
    const s = setup(() => 'x', { d1: records }, { shared, installId: 'pc', checklist: list(1) });
    await deal(s.repo);
    const read = records.slice(0, 12).concat(records.slice(300, 303));
    const result = {
      v: 1, at: '2026-07-17T12:00:00Z', pc: 'pc', n: 1,
      item: 'c1', result: 'ok', docs: read.map(({ docId }) => docId),
    };
    plantChecks(shared, JSON.stringify(result) + '\n');
    expect(val(await s.ai.progress('d1'))).toEqual({
      folders: [
        { folder: 'vdr', files: 300, read: 12 },
        { folder: 'reports', files: 300, read: 3, copies: 1 },
      ],
      checklist: { items: 1, satisfied: 1, findings: 0, gaps: 0, unsettled: 0 },
    });
  });

  it('a first pass in which no reply could be used does not write "everything checked"', async () => {
    // the fast agent is unusable too: the first pass's look, as well as the standard model, gets no reply that could
    // be used
    const shared = new Mem();
    const s = setup(() => 'I am sorry, I cannot help with that.', room(), {
      shared,
      installId: 'pc',
      checklist: list(25),
      agent: () => 'Sorry?',
    });
    await deal(s.repo);
    const r = val(await s.ai.firstPass('d1')); const checked = val(await s.ai.checked('d1')); const gaps = val(await s.ai.gaps('d1'));
    const lines = checkLines(shared);
    expect(r.unsettled.length).toBe(25); expect(checked.at).toBeNull(); expect(gaps).toEqual([]); expect(lines.find((l) => l.full)).toBeUndefined();
    // nothing was read to a result, so nothing counts as read; and only the first attempt at each batch of four was sent back to be put right
    expect(val(await s.ai.progress('d1'))).toEqual({
      folders: [{ folder: 'vdr', files: 3, read: 0 }],
      checklist: { items: 25, satisfied: 0, findings: 0, gaps: 0, unsettled: 25 },
    });
    // the agent looks at the 25 items in 7 batches of four, and each batch's unusable answer is sent back once to be
    // put right; no look cited a document, so the standard model has nothing to settle and is never asked
    const used = s.usage.find((u) => u.run === 'firstPass')!.calls
      .map((l) => `${l.kind}/${l.model} x${l.calls}`)
      .sort();
    expect(used).toEqual(['answer/fast x14', 'fix/fast x14']);
    // and when a later run settles them all, it is written then
    const t = setup(okAll, room(), { shared, installId: 'pc', repo: s.repo, checklist: list(25) }); expect(val(await t.ai.firstPass('d1')).unsettled).toEqual([]); expect(val(await t.ai.checked('d1')).at).not.toBeNull();
  });

  it('"Check everything" with nothing to check is refused, and with every reply unusable says what it could not check and does not move the date', async () => {
    const none = setup(() => 'x', room(), {}); await deal(none.repo);                                   // no checklist at all
    const a = await none.ai.checkAll({ dealId: 'd1' });
    expect(!a.ok && a.error).toEqual({ kind: 'rejected', message: 'There is nothing to check yet: this deal has no checklist items and no open findings' }); expect(val(await none.ai.checked('d1')).at).toBeNull(); expect(none.all.length).toBe(0);

    const bad = setup(() => 'Sorry?', room(), { checklist: list(25), verify: () => 'Sorry?', agent: () => 'Sorry?' });
    await deal(bad.repo);
    const sources = [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }];
    await finding(bad.repo, 'f_1', 'Margin differs', { sources });
    const b = val(await bad.ai.checkAll({ dealId: 'd1' })); const b2 = val(await bad.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(b).toMatchObject({
      at: null,
      itemsInRound: 25,
      findingsInRound: 1,
      toReassess: 0,
      newFindings: 0,
      offerDeep: false,
      unchecked: { items: 25, findings: 1 },
    });
    expect(b2).toMatchObject({ at: null, unchecked: { items: 25, findings: 1 } });
    expect(val(await bad.ai.checked('d1')).at).toBeNull();
  });

  it('documents that cannot be found on this PC are not read: no model is asked without them, nothing is recorded as satisfied against them, and an answer says so', async () => {
    const shared = new Mem();
    const search = { tool: 'search', what: 'documents', query: 'credit agreement margin' };
    const s = setup((c) => {
      if (c.prompt.includes('Check each of these')) return okAll(c);
      if (c.prompt.includes('This is turn 1 of')) return search;
      return { text: 'The margin is 2.25%.', sources: [] };
    }, room(),
      { shared, installId: 'pc', checklist: list(3), wanted: async () => [] });                         // as when the deal's folder is not at that path on this PC, or the files were replaced
    await deal(s.repo); const r = val(await s.ai.firstPass('d1')); const lines = checkLines(shared).filter((l) => l.item);
    expect(s.calls.length).toBe(0); expect(r.unsettled.length).toBe(3); expect(lines.every((l) => l.result === 'unsettled' && l.docs.length === 0)).toBe(true); expect(val(await s.ai.checked('d1')).at).toBeNull();
    const a = await s.ai.answer(ask('What is the margin in the credit agreement?'));
    // the chat agent's main session is told, and answers with nothing to cite: no document reached a model
    expect(a.ok && a.value.sources).toEqual([]);
    expect(s.calls.map((c) => c.files.length)).toEqual([0, 0]);
    expect(s.calls[1].prompt).toContain('The documents for this could not be opened on this PC.');
    // a finding whose documents cannot be opened is not asked about with nothing to read: it is reported as not checked
    await finding(s.repo, 'f_1', 'Margin differs', { sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }] }); const ca = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(s.verifyCalls.length).toBe(0); expect(ca).toMatchObject({ at: null, unchecked: { items: 3, findings: 1 } });
    // some can be opened and some cannot: only those that can are read, cited and recorded
    const part = setup(
      (c) => {
        if (c.prompt.includes('Check each of these')) return okAll(c);
        if (c.prompt.includes('This is turn 1 of')) return search;
        return { text: 'The term sheet agrees. [^1]', sources: [{ doc: nth(c, 1), page: 3 }] };
      },
      room(),
      {
        shared: new Mem(),
        installId: 'pc',
        checklist: list(1),
        wanted: async (_d, ids) =>
          [TS]
            .filter((x) => ids.includes(x.docId))
            .map((x) => ({ docId: x.docId, name: x.name, read: () => new TextEncoder().encode(x.name) })),
      },
    );
    await deal(part.repo);
    const b = val(await part.ai.answer(ask('What is the margin?')));
    expect(sentNames(part.calls[1])).toEqual(['Term sheet.pdf']);
    expect(b.sources.map((x) => x.doc)).toEqual(['Term sheet.pdf']);
    expect(b.read).toEqual({ docs: 1, of: 3 });
    val(await part.ai.firstPass('d1'));
    expect(val(await part.ai.progress('d1')).folders).toEqual([{ folder: 'vdr', files: 3, read: 1 }]);
  });

  it('a copy of a document is counted where it sits, and the document only once, at its first place', async () => {
    const A = doc(1, 'Credit Agreement.pdf', { copies: [{ folder: 'vdr', rel: 'old/FA.pdf', name: 'FA.pdf' }, { folder: 'reports', rel: 'FA copy.pdf', name: 'FA copy.pdf' }] });
    const s = setup(() => 'x', { d1: [A, TS] }, {}); await deal(s.repo);
    expect(val(await s.ai.progress('d1')).folders).toEqual([
      { folder: 'vdr', files: 2, read: 0, copies: 1 },
      { folder: 'reports', files: 0, read: 0, copies: 1 },
    ]);
  });

  it('a first run that was cut short, then more documents: what the cut-short run settled is set against the documents as they are now', async () => {
    const shared = new Mem(); const recs: Record<string, DocRecord[]> = room(); let down = false; let n = 0;
    const LIST = { broad: [{ id: 'g1', text: 'A decommissioning bond is in place' }, { id: 'g2', text: 'The margin is as in the term sheet' }], product: [], sector: [] };
    const s = setup((c) => { if (down && itemsIn(c).some((it) => it.text.includes('margin'))) { const e: any = new Error('ECONNREFUSED'); e.code = 'unreachable'; throw e; } n++;
      return { items: itemsIn(c).map((it) => (it.text.includes('decommissioning') ? (c.files.some((f) => f.name.includes('Decommissioning')) ? { id: it.tag, ...OK(c) } : { id: it.tag, result: 'more', need: 'decommissioning bond' }) : { id: it.tag, ...OK(c) })) }; },
      recs, { shared, installId: 'pc', checklist: () => LIST, batch: 1 });
    await deal(s.repo); down = true; const first = await s.ai.firstPass('d1'); expect(first.ok).toBe(false);                 // item g1 settled as a gap, then the service went away
    recs.d1.push(doc(9, 'Decommissioning bond.pdf', { rel: '08 Security/Decommissioning bond.pdf', words: ['decommissioning', 'bond', 'surety'] }));   // the second folder arrives
    down = false; const second = val(await s.ai.firstPass('d1')); const third = val(await s.ai.firstPass('d1'));
    expect(second.gaps).toEqual([]); expect(third.gaps).toEqual([]);
    // g1: the agent's pass is written first, the sample's gap replaces it, and the new document settles it
    expect(checkLines(shared).filter((l) => l.item === 'g1').map((l) => l.result)).toEqual(['ok', 'gap', 'ok']);
    expect(val(await s.ai.checked('d1')).at).not.toBeNull();
    const calls = s.all.length; val(await s.ai.firstPass('d1')); expect(s.all.length).toBe(calls);                                              // and with nothing changed, nothing more is asked
  });

  it('when the fast model says a new document touches a finding, the check that follows is given that document, and the reason on the mark names it', async () => {
    const recs: Record<string, DocRecord[]> = room(); const LIST = { broad: [{ id: 'k1', text: 'The margin is as in the term sheet' }], product: [], sector: [] };
    const usual = agentReads(recs);
    const notice = 'vdr/Notice March 14.pdf';
    // the agent of the re-check reads the scanned notice when it is there
    const agent = (c: Call) => {
      if (!/raised on the deal earlier/.test(c.prompt)) return usual(c);
      const id = recordsIn(c.prompt)[0].tag;
      return /This is turn 1 of/.test(c.prompt) ? { tool: 'read', docs: [notice] } : { items: [{ id, result: 'ok' }] };
    };
    const s = setup(okAll, recs, { agent, checklist: () => LIST, verify: (c) => ({ stands: c.files.some((f) => f.name.includes('Notice')) }).stands ? { stands: false } : (c.model === 'fast' ? { stands: true } : { stands: true }),
      affects: () => ({ affected: ['f_1'] }) });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue contract covers less capacity than the base case assumes',
      { body: ['The offtake contract covers part of the capacity only. [^1]'], sources: [{ doc: IM.name, loc: 'p. 2',
      docId: IM.docId }] });
    val(await s.ai.firstPass('d1'));
    recs.d1.push(doc(11, 'Capacity study.pdf', { words: ['capacity', 'base', 'case'] }), doc(12, 'Revenue forecast.pdf', { words: ['revenue', 'capacity'] }), doc(13, 'Offtake pricing note.pdf', { words: ['offtake', 'contract'] }), doc(14, 'Notice March 14.pdf', { words: [] }));   // the last is a scanned termination notice
    const r = val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']); expect(sentNames(s.verifyCalls[0])).toContain('Notice March 14.pdf'); expect(r.marked).toEqual(['f_1']);   // the model named the finding and no document: the agent reads the notice
    // and when the model names the document, that is the one the check is given and the one the reason names, however little its words say
    const s2 = setup(okAll, recs, { checklist: () => LIST, verify: () => ({ stands: false }),
      affects: () => ({ affected: [`f_1 ${doc(14, '').docId}`] }) });
    recs.d1 = [FA, TS, IM];
    await deal(s2.repo);
    await finding(s2.repo, 'f_1',
      'Revenue contract covers less capacity than the base case assumes',
      { body: ['The offtake contract covers part of the capacity only. [^1]'], sources: [{ doc: IM.name, loc: 'p. 2',
      docId: IM.docId }] });
    val(await s2.ai.firstPass('d1')); recs.d1.push(doc(11, 'Capacity study.pdf', { words: ['capacity', 'base', 'case'] }), doc(14, 'Notice March 14.pdf', { words: [] }));
    val(await s2.ai.firstPass('d1')); const f = val(await s2.repo.get('finding', 'f_1'))!.envelope.data as any;
    const listed = (n: number,
      text: string) => `BEGIN DOCUMENT TEXT ${doc(n, '').docId}\n${text}\nEND DOCUMENT TEXT ${doc(n, '').docId}`;
    const study = listed(11, 'vdr/Capacity study.pdf — words: capacity, base, case');
    expect(s2.affectCalls[0].prompt).toContain(`${study}\n${listed(14, 'vdr/Notice March 14.pdf')}\n`);
    expect(sentNames(s2.verifyCalls[0])).toContain('Notice March 14.pdf');
    expect(f.updatedWhy).toBe('Notice March 14.pdf arrived');
    // the document the model names is the one, even when another arrival has no words to go by
    const s3 = setup(okAll, recs, { checklist: () => LIST, verify: () => ({ stands: false }),
      affects: () => ({ affected: [`f_1 ${doc(11, '').docId}`] }) });
    recs.d1 = [FA, TS, IM]; await deal(s3.repo); await finding(s3.repo, 'f_1', 'Revenue contract covers less capacity than the base case assumes', { sources: [{ doc: IM.name, loc: 'p. 2', docId: IM.docId }] });
    val(await s3.ai.firstPass('d1')); recs.d1.push(doc(11, 'Capacity study.pdf', { words: ['capacity', 'base', 'case'] }), doc(14, 'Notice March 14.pdf', { words: [] })); val(await s3.ai.firstPass('d1'));
    expect((val(await s3.repo.get('finding', 'f_1'))!.envelope.data as any).updatedWhy).toBe('Capacity study.pdf arrived'); expect(sentNames(s3.verifyCalls[0])).not.toContain('Notice March 14.pdf');
  });

  it('a PC signed out while looking at responses lets go of the look after the cap, so another PC can look', async () => {
    const shared = new Mem();
    const hears = (c: Call) => heardAs(c, 'F1 q_7');
    const s = setup(() => 'x', room(), { shared, installId: 'pc', timing: { giveUp: 50 }, hears });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Margin differs between the credit agreement and the term sheet', { sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }] });
    await question(s.repo, 'q_7', 7, 'What margin was agreed?', 'The margin was corrected to 2.25% in the signed credit agreement.');
    const signedOut = tokenHolder({}); const answer = s.svc.script;
    s.svc.script = async (c) => { await signedOut.get(); return answer(c); };          // as North does: every call waits on the sign-in
    await s.ai.responses('d1');
    const mine = checkLines(shared); const claimed = mine.flatMap((l) => l.claim?.keys ?? []); const released = mine.flatMap((l) => l.release?.keys ?? []);
    expect(claimed).toContain('hear'); expect(released).toContain('hear');
  });

  it('a response is not recorded as looked at when the look failed or there was nothing to look at, and it is set against a finding raised later', async () => {
    const shared = new Mem();
    const hears = (c: Call) => heardAs(c, 'F1 q_7');
    const s = setup(() => 'x', room(), { shared, installId: 'pc', hears, verify: () => 'I cannot say.' });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Margin differs between the credit agreement and the term sheet', { sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }] });
    await question(s.repo, 'q_7', 7, 'What margin was agreed?', 'The margin was corrected to 2.25% in the signed credit agreement.');
    const r = val(await s.ai.responses('d1')); const again = val(await s.ai.responses('d1'));
    expect(r).toEqual({ heard: ['q_7'], marked: [] }); expect(again.heard).toEqual(['q_7']); expect(s.hearCalls.length).toBe(2); expect(checkLines(shared).filter((l) => l.heard).every((l) => !l.heard.against.includes('f_1'))).toBe(true);   // tried again, since no model gave an answer on the finding
    // no open finding yet: the response is recorded as heard with no model asked; a finding raised afterwards never meets it
    const sh2 = new Mem();
    const settles = () => ({ stands: false });
    const t = setup(() => 'x', room(), { shared: sh2, installId: 'pc', hears, verify: settles });
    await deal(t.repo); await question(t.repo, 'q_7', 7, 'What margin was agreed?', 'The margin was corrected to 2.25% in the signed credit agreement.');
    const r1 = val(await t.ai.responses('d1')); await finding(t.repo, 'f_1', 'Margin differs between the credit agreement and the term sheet', { sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }] });
    const r2 = val(await t.ai.responses('d1'));
    expect(r1).toEqual({ heard: [], marked: [] }); expect(t.hearCalls.length).toBe(1); expect(r2).toEqual({ heard: ['q_7'], marked: ['f_1'] });   // nothing was asked until there was a finding to set it against
  });

  // what matters most is often said in one place only, such as a one-page letter refusing a permit
  it('a finding stands on a single page that opens, at the first call', async () => {
    const s = setup(
      (c) => ({
        items: itemsIn(c).map((it) => ({
          id: it.tag,
          result: 'finding',
          title: 'The use permit was refused',
          workstream: 'Legal',
          body: ['The county denied the conditional use permit. [^1]'],
          next: 'Ask the sponsor for the appeal.',
          sources: [{ doc: nth(c, 1), page: 1, quote: 'denied the conditional use permit' }],
        })),
      }),
      room(),
      { checklist: list(1) },
    );
    await deal(s.repo); const r = val(await s.ai.firstPass('d1'));
    expect(r.written.length).toBe(1); expect(r.unsettled).toEqual([]); expect(s.calls.length).toBe(1);
    const held = val(await s.repo.get('finding', r.written[0]));
    const data = held?.envelope.data as Pick<Finding, 'sources' | 'body'>;
    expect(data.sources.map((x) => x.loc)).toEqual(['p. 1']);
    expect(data.body).toEqual([
      ['The county denied the conditional use permit.', { cite: 1, before: ' ' }],
    ]);
  });

  it('the same page cited twice is one source, with one marker', async () => {
    const s = setup(
      (c) => ({
        items: itemsIn(c).map((it) => ({
          id: it.tag,
          result: 'finding',
          title: 'Margin looks high',
          workstream: 'Legal',
          body: ['It is high. [^1][^2]', 'Set in the margin clause. [^2]'],
          next: '',
          sources: [
            { doc: nth(c, 1), page: 3 },
            { doc: nth(c, 1), page: 3, quote: 'margin' },
          ],
        })),
      }),
      room(),
      { checklist: list(1) },
    );
    await deal(s.repo); const r = val(await s.ai.firstPass('d1')); expect(r.written.length).toBe(1);
    const held = val(await s.repo.get('finding', r.written[0]));
    const data = held?.envelope.data as Pick<Finding, 'sources' | 'body'>;
    expect(data.sources).toMatchObject([{ loc: 'p. 3', quote: 'margin' }]);
    expect(data.sources).toHaveLength(1);
    expect(data.body).toEqual([
      ['It is high.', { cite: 1, before: ' ' }],
      ['Set in the margin clause.', { cite: 1, before: ' ' }],
    ]);
  });

  it('a cell written two ways is one source, and a quote of only spaces gives way to a real one', async () => {
    const MODEL = doc(77, 'Credit agreement model.xlsx', { words: ['facility', 'agreement'] });
    const s = setup(
      (c) => {
        const m = /^(doc_[0-9a-f]{24}): [^\n]*Credit agreement model\.xlsx/m.exec(c.prompt)?.[1] ?? nth(c, 1);
        return {
          items: itemsIn(c).map((it) => ({
            id: it.tag,
            result: 'finding',
            title: 'Sizing differs',
            workstream: 'Financial',
            body: ['A. [^1] B. [^2] C. [^3]', 'D. [^4] [^5]'],
            next: '',
            sources: [
              { doc: m, cell: 'Debt!$B$2', quote: '   ' },
              { doc: m, cell: 'debt!b2', quote: '1.20x' },
              { doc: m, cell: 'Debt!B2' },
              { doc: m, cell: 'Debt!C3' },
              { doc: m, sheet: 'Debt', cell: 'C3' },
            ],
          })),
        };
      },
      { d1: [MODEL] },
      { checklist: list(1) },
    );
    await deal(s.repo); const r = val(await s.ai.firstPass('d1')); expect(r.written.length).toBe(1);
    const held = val(await s.repo.get('finding', r.written[0]));
    const data = held?.envelope.data as Pick<Finding, 'sources' | 'body'>;
    expect(data.sources.map((x) => [x.loc, x.quote])).toEqual([['Debt!$B$2', '1.20x'], ['Debt!C3',
      undefined]]);
    expect(data.body).toEqual([
      ['A.', { cite: 1, before: ' ' }, ' B.', { cite: 1, before: ' ' }, ' C.', { cite: 1, before: ' ' }],
      ['D.', { cite: 2, before: ' ' }],
    ]);
  });

  it('a finding with no citation that opens is sent back, and is not raised', async () => {
    const s = setup(
      (c) => ({
        items: itemsIn(c).map((it) => ({
          id: it.tag,
          result: 'finding',
          title: 'Margin looks high',
          workstream: 'Legal',
          body: ['It is high. [^1]'],
          next: '',
          sources: [{ doc: nth(c, 1), page: 999 }],
        })),
      }),
      room(),
      { checklist: list(1) },
    );
    await deal(s.repo); const r = val(await s.ai.firstPass('d1'));
    expect(r.written).toEqual([]); expect(r.unsettled).toEqual(['c1']); expect(s.calls[1].prompt).toContain('it needs at least one citation naming a document you were given');
  });

  it('the spot check: a sampled result the standard model could not read is not counted as agreement', async () => {
    const mk = async (second: (c: Call) => unknown) => {
      let phase = 0; const shared = new Mem(); const s = setup((c) => (phase === 0 || c.model === 'fast' ? okAll(c) : second(c)), room(), { shared, installId: 'pc', checklist: list(10) }); await deal(s.repo); val(await s.ai.firstPass('d1')); phase = 1; return { ...s, shared }; };
    const latest = (shared: Mem) => { const m = new Map<string, string>(); for (const l of checkLines(shared)) if (l.item) m.set(l.item, l.result); return [...m.values()].reduce((acc: Record<string, number>, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {}); };
    // the standard model, looking at the sample of five, raises a finding on one of them
    const a = await mk((c) => ({
      items: itemsIn(c).map((it, i) =>
        i === 0
          ? {
              id: it.tag,
              result: 'finding',
              title: `Problem with ${it.text}`,
              workstream: 'Legal',
              body: ['Bad. [^1] Worse. [^2]'],
              next: '',
              sources: [
                { doc: nth(c, 1), page: 1 },
                { doc: nth(c, 1), page: 2 },
              ],
            }
          : { id: it.tag, ...OK(c) },
      ),
    }));
    const ra = val(await a.ai.checkAll({ dealId: 'd1' })); expect(ra.sample).toEqual({ size: 5, overturned: 1 }); expect(ra.offerDeep).toBe(false);          // one in five is not more than one in five: the rule as it was set
    // the standard model's replies on the sample cannot be read at all
    const b = await mk(() => 'Sorry?'); const was = val(await b.ai.checked('d1')).at; const rb = val(await b.ai.checkAll({ dealId: 'd1' }));
    expect(rb.sample).toEqual({ size: 0, overturned: 0 }); expect(rb.unchecked).toEqual({ items: 5, findings: 0 }); expect(rb.at).toBeNull(); expect(val(await b.ai.checked('d1')).at).toBe(was); expect(latest(b.shared)).toEqual({ ok: 5, unsettled: 5 });
  });
});

