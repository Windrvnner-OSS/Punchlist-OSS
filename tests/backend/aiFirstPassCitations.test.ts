import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { markedAgainst, revisions } from './comparisonFixture';
import { citedFromModel } from '../../src/domain/cite';
import {
  ask,
  deal,
  doc,
  FA,
  IM,
  MODEL,
  sentNames,
  setup,
  TS,
  val,
  type Call,
  quoted,
  tag,
  findingsWith,
  longFindingDetail as long,
  fittingFindingBody as fits,
  lockupChecklist as one,
  storedFindings,
} from './aiKit';
import { describe, it, expect, vi } from 'vitest';
import { WORKSTREAMS } from '../../src/domain/model';
import { asRecord } from '../../src/backend/documentData';
import { itemsIn } from './reviewKit';
import {
  LIST,
  USUAL_FLAGS,
  idOf,
  tomb,
  unusableSizingText,
  usual,
  usualFor,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('the first pass', () => {
  it(
    'the first pass checks the documents against the three layers of the checklist: a ' +
      'finding with its sources, a gap where there is no document, nothing for what is satisfied',
    async () => {
      const asked: unknown[] = [];
      const s = setup(usual, undefined, {
        flags: USUAL_FLAGS,
        checklist: (d) => {
          asked.push(d);
          return LIST;
        },
      });
      val(
        await s.repo.transaction({
          writes: [
            {
              kind: 'deal',
              id: 'd1',
              data: { id: 'd1', name: 'Project Proseware', product: 'Construction loan', sector: 'Onshore wind' },
              expectedRev: null,
            },
          ],
          index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
        }),
      );
      val(await tomb(s.repo, 'f_gone', 'deleted by a person before', 'b4'));
      const r = val(await s.ai.firstPass('d1'));
      expect(asked).toEqual([
        { id: 'd1', name: 'Project Proseware', product: 'Construction loan', sector: 'Onshore wind' },
      ]); // the checklist is chosen outside: it is given the deal
      // one list, broad then product then sector, put to the agent four at a time; an item worded like an earlier
      // one, or with an id already used, or with no id or no words, is not checked
      // the fast agent passes b2 and flags the other seven, which the standard model settles together on the documents
      // the agent cited; what it did not settle goes to it again, and only then to the thorough one; the three it says
      // need other documents are looked for again and settled once more; b2, the one pass (fewer than five, so all are
      // sampled), is confirmed last
      expect(
        s.calls.map((c) => [
          c.model,
          itemsIn(c)
            .map((it) => idOf(it.text))
            .join(),
        ]),
      ).toEqual([
        ['standard', 'b1,b3,b4,p1,s1,s2,s3'],
        ['standard', 's2,s3'],
        ['thorough', 's2,s3'],
        ['standard', 'b3,p1,s1'],
        ['standard', 'b2'],
      ]);
      expect(sentNames(s.calls[0])).toEqual([
        'Credit Agreement.pdf',
        'Information memorandum.pdf',
        'Model v12.xlsx',
        'Term sheet (signed).pdf',
      ]);
      expect(sentNames(s.calls[2])).toEqual(sentNames(s.calls[0]));
      // the second turn is not a blind rerun: each item goes back with what was wrong with it and what was sent
      const retry = s.calls[1].prompt;
      const rejected = JSON.stringify({ id: 's2', ...usualFor('s2', s.calls[0]) });
      const why =
        'As a finding it needs at least one citation naming a document you were given, by its id, and a page ' +
        'that document has (or a sheet and cell for a spreadsheet), and none of yours do.';
      expect(retry).toContain('This is a second look. Your first replies on these items could not be used.');
      expect(retry).toContain(asRecord('s2', `${why} You sent: ${rejected}`));
      expect(retry.replace(asRecord('s2', `${why} You sent: ${rejected}`), '')).not.toContain(unusableSizingText);
      expect(retry).toContain(asRecord('s3', 'It was missing from your reply.'));
      expect(sentNames(s.calls[1])).toEqual(sentNames(s.calls[0]));
      expect(s.calls[2].prompt).not.toContain('second look');
      expect(s.calls[0].prompt).toContain(`one of ${WORKSTREAMS.join(' | ')}, or "" when unsure`);
      expect(s.calls[0].prompt).toContain('HR & Benefits'); // the firm's list, from the control file
      // what it leaves
      const stored = await storedFindings(s.repo);
      // findings have no code
      expect(stored.map((f) => [f.title, f.status, f.origin, f.reviewed, f.sources.length, 'code' in f])).toEqual([
        ['Lock-up ratio differs between the credit agreement and the term sheet', 'open', 'ai', null, 2, false],
        ['Debt sizing in the model departs from the term sheet', 'open', 'ai', null, 2, false],
      ]);
      expect(stored[0].body).toEqual([
        ['The draft sets it at 1.25x.', { cite: 1, before: ' ' }],
        ['The term sheet has 1.30x.', { cite: 2, before: ' ' }],
      ]);
      expect(stored[0].sources[1]).toEqual(quoted({ doc: TS.name, loc: 'p. 3', docId: TS.docId }));
      expect(stored[0].id).toMatch(/^f_[0-9A-Z]{26}$/);
      expect(stored[1].sources).toEqual([
        quoted({ doc: MODEL.name, loc: 'Debt!B2', docId: MODEL.docId }),
        quoted({ doc: TS.name, loc: 'p. 4', docId: TS.docId }),
      ]);
      expect(r.written).toEqual(stored.map((f) => f.id));
      expect(s.announced).toEqual(r.written);
      expect(r.gaps).toEqual([
        { id: 'b3', title: 'An insurance advisor report covers the construction period' },
        { id: 'p1', title: 'Derivatives have been signed off by the directors' },
        { id: 's1', title: 'The interconnection permit is in place' },
      ]); // the documents the agent read do not settle what each would need
      expect(r.unsettled).toEqual(['s3']); // neither model gave a usable reply: not a finding, not a gap
      const before = s.calls.length;
      expect(val(await s.ai.gaps('d1'))).toEqual(r.gaps);
      expect(s.calls.length).toBe(before); // gaps cost no call
    },
  );

  it(
    'an item is not closed on a report of other documents: the agent opens the folder ' +
      'that holds them, reads them, and the standard model judges those',
    async () => {
      const P1 = doc(11, 'ENV-2024-0043.pdf', { rel: '05 Permits/ENV-2024-0043.pdf', pages: 6 });
      const P2 = doc(12, 'Scan 7.pdf', { rel: '05 Permits/Scan 7.pdf', pages: 3 });
      const LUNCH = doc(13, 'Lunch menu.pdf', { rel: '09 Misc/Lunch menu.pdf' });
      const agent = [
        { tool: 'open_folder', folder: 'vdr/05 Permits' },
        { tool: 'read', docs: ['vdr/05 Permits/ENV-2024-0043.pdf', 'vdr/05 Permits/Scan 7.pdf'] },
        {
          items: [
            {
              id: 'x1',
              result: 'ok',
              where: [quoted({ doc: P1.docId, page: 4 }), quoted({ doc: P2.docId, page: 1 })],
            },
            { id: 'x2', result: 'gap', need: 'interconnection facilities study' },
          ],
        },
      ];
      // two passes (fewer than five) are both sampled: the gap is searched for once more, and again nothing is found
      const again = { items: [{ id: 'x2', result: 'gap', need: 'interconnection facilities study' }] };
      const s = setup(
        (c) => ({
          items: itemsIn(c).map((it) => ({
            id: it.tag,
            result: 'finding',
            title: 'The environmental permit carries a noise condition',
            workstream: 'Environmental & Social',
            body: ['Condition 4 limits night-time operation. [^1] The scan repeats it. [^2]'],
            next: 'Ask the technical advisor.',
            sources: [quoted({ doc: tag(c, P1), page: 4 }), quoted({ doc: tag(c, P2), page: 1 })],
          })),
        }),
        { d1: [FA, TS, IM, MODEL, P1, P2, LUNCH] },
        {
          agent: (_c, n) => agent[n - 1] ?? again,
          checklist: () => ({
            broad: [
              { id: 'x1', text: 'Every consent is in place and unconditional' },
              { id: 'x2', text: 'The link to the network is contracted' },
            ],
            product: [],
            sector: [],
          }),
        },
      );
      await deal(s.repo);
      const r = val(await s.ai.firstPass('d1'));
      // the folder's own files are listed, found by where they are
      expect(s.agentCalls[1].prompt).toContain('vdr/05 Permits/Scan 7.pdf');
      expect(s.agentCalls[1].prompt).not.toContain('Lunch menu.pdf');
      expect(s.calls.length).toBe(1);
      expect(sentNames(s.calls[0])).toEqual(['ENV-2024-0043.pdf', 'Scan 7.pdf']);
      // judged against what the agent cited, not the whole room
      expect(s.calls[0].prompt).toContain('vdr/05 Permits/ENV-2024-0043.pdf (6 pages)');
      expect(r.written.length).toBe(1);
      expect((await storedFindings(s.repo))[0].sources.map((x) => [x.doc, x.loc])).toEqual([
        ['ENV-2024-0043.pdf', 'p. 4'],
        ['Scan 7.pdf', 'p. 1'],
      ]);
      // nothing in the room answers the second item: a gap
      expect(r.gaps).toEqual([{ id: 'x2', title: 'The link to the network is contracted' }]);
    },
  );

  describe('model text longer than the target is sent back, never cut', () => {
    const run = async (bodyFor: (n: number) => string[]) => {
      let n = 0;
      const s = setup((c) => (++n, findingsWith(c, bodyFor(n))), undefined, { checklist: () => one });
      await deal(s.repo);
      val(await s.ai.firstPass('d1'));
      return { s, stored: await storedFindings(s.repo) };
    };

    it('a finding whose detail runs over is asked for again and stored whole', async () => {
      const { s, stored } = await run((n) => (n === 1 ? [long] : fits));
      expect(s.calls.length).toBeGreaterThan(1);
      // asked again, with the reason
      expect(s.calls[1].prompt).toContain('Your last reply had a text over 29,490 characters');
      expect(stored.map((f) => f.body)).toEqual([fits.map((paragraph) => citedFromModel(paragraph, 2))]);
    });
  });

  it('a quote the model gives for a place cited twice is stored exactly as given, edge spaces included', async () => {
    const quote = '  Lock-up Ratio means 1.25:1\n';
    const one = { broad: [{ id: 'x1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
    const sources = (c: Call) => [
      { doc: tag(c, FA), page: 14, quote },
      { doc: tag(c, FA), page: 14, quote },
    ];
    const body = ['It is set at 1.25x. [^1] And again. [^2]'];
    const finding = (c: Call) => ({
      result: 'finding',
      title: 'The lock-up ratio is open',
      workstream: 'Legal',
      body,
      next: '',
      sources: sources(c),
    });
    const answer = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...finding(c) })) });
    const s = setup(answer, undefined, { checklist: () => one });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect((await storedFindings(s.repo))[0].sources.map((x) => x.quote)).toEqual([quote]);
  });

  it(
    'a blackline not shown to be against this deal’s draft never settles an item or raises a finding by itself; ' +
      'beside one of this deal’s own documents it may',
    async () => {
      const PRE = doc(81, 'Credit Agreement (blackline).pdf', {
        pages: 40, summary: 'The lock-up ratio changes.', ...markedAgainst(FA),
      });
      const one = { broad: [{ id: 'k1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
      const run = async (answer: (c: Call) => object) => {
        const s = setup(
          (c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...answer(c) })) }),
          { d1: [FA, PRE] },
          { checklist: () => one },
        );
        await deal(s.repo);
        return { r: val(await s.ai.firstPass('d1')), s };
      };
      const ok = (cite: (c: Call) => object[]) => (c: Call) =>
        c.prompt.includes('Add "where"') ? { result: 'ok', where: cite(c) } : { result: 'ok' };
      const only = await run(ok((c) => [{ doc: tag(c, PRE), page: 2 }]));
      expect(only.r).toEqual({
        written: [],
        gaps: [{ id: 'k1', title: 'The lock-up ratio is agreed' }],
        unsettled: [],
        marked: [],
      });
      expect(
        (
          await run(
            ok((c) => [
              { doc: tag(c, PRE), page: 2 },
              { doc: tag(c, FA), page: 14 },
            ]),
          )
        ).r,
      ).toEqual({ written: [], gaps: [], unsettled: [], marked: [] });
      const finding = (cite: (c: Call) => object[]) => (c: Call) => ({
        result: 'finding',
        title: 'Lock-up ratio is below market',
        workstream: 'Legal',
        body: ['It is 1.10x. [^1]'],
        sources: cite(c),
      });
      expect((await run(finding((c) => [{ doc: tag(c, PRE), page: 2 }]))).r.written).toEqual([]);
      expect(
        (
          await run(
            finding((c) => [
              { doc: tag(c, PRE), page: 2 },
              { doc: tag(c, FA), page: 14 },
            ]),
          )
        ).r.written.length,
      ).toBe(1);
    },
  );

  const title =
    'tells this deal’s own blackline from one not shown to be against this deal’s draft, ' +
    'and keeps today’s rules for its own';

  it(title, async () => {
    const OLD = doc(82, 'SPA.docx', { rel: 'Drafts/2026-03-01/SPA.docx' });
    const NEW = doc(83, 'SPA.docx', { rel: 'Drafts/2026-04-15/SPA.docx' });
    const OWN = doc(84, 'SPA Redline to SPA.pdf', { rel: 'Drafts/2026-04-15/SPA Redline to SPA.pdf', pages: 30 });
    const LT = doc(85, 'LTSA.pdf');
    const BETA = doc(86, 'Coho LTSA.pdf');
    const OTHER = doc(87, 'LTSA Redline to Coho LTSA.pdf', { pages: 30 });
    Object.assign(NEW, { decision: revisions(OLD.docId, NEW.docId) });
    Object.assign(OWN, markedAgainst(NEW, OLD));
    Object.assign(OTHER, markedAgainst(LT, BETA));
    const s = setup(
      () => ({ text: 'ok', sources: [] }),
      { d1: [OLD, NEW, OWN, LT, BETA, OTHER] },
      {
        turn: (c) => ({
          text: 'Caps moved. [^1] [^2]',
          sources: [
            { doc: tag(c, OWN), page: 3 },
            { doc: tag(c, BETA), page: 4 },
          ],
        }),
      },
    );
    const r = val(
      await s.ai.answer(
        ask('What changed?', {
          attachments: [
            { doc: OWN.name, docId: OWN.docId },
            { doc: OTHER.name, docId: OTHER.docId },
            { doc: BETA.name, docId: BETA.docId },
          ],
        }),
      ),
    );
    const p = s.turns[0].prompt;
    const [own, other] = [tag(s.turns[0], OWN), tag(s.turns[0], OTHER)];
    expect(p).toContain(`${own} is a blackline: a comparison of two drafts with the changes marked`);
    expect(p).not.toContain(`${own} compares`);
    expect(p).toContain(
      `${other} compares its clean draft with another document, ` +
        'which may or may not be an earlier draft of this deal.',
    );
    expect(r.sources.map((x) => [x.doc, x.reading])).toEqual([
      [OWN.name, true],
      [BETA.name, undefined],
    ]);
  });
});
