import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import {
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
  LOCKUP_FLAG,
  tag,
  TWELVE,
  twelve,
  finding,
} from './aiKit';
import { Mem } from '../adapters/memRepo';
import { describe, it, expect, vi } from 'vitest';
import { asRecord } from '../../src/backend/documentData';
import { qid, LISTED_ID, itemsIn, affectedAs, expectAskedAgainNaming } from './reviewKit';
import {
  findingData,
  question,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('when something changes', () => {
  it(
    'new documents are followed through: the fast model says what they could affect, ' +
      'and a finding that no longer stands is marked for a person',
    async () => {
      const recs = { d1: [FA, TS, IM, MODEL] };
      const NOTICE = doc(30, 'Offtake termination notice.pdf', {
        rel: 'Notes/Offtake termination notice.pdf',
        pages: 2,
        summary: 'Notice terminating the offtake agreement.',
      });
      let stands = false;
      const s = setup(twelve(), recs, {
        flags: LOCKUP_FLAG,
        checklist: () => TWELVE,
        affects: (c) => affectedAs(c, 'F1 N1', 'C7'),
        verify: () => ({ stands }),
      });
      await deal(s.repo);
      const first = val(await s.ai.firstPass('d1'));
      expect(first.written.length).toBe(1);
      expect(first.marked).toEqual([]);
      expect(s.affectCalls.length + s.verifyCalls.length).toBe(0); // nothing has changed yet: nothing to follow
      const f1 = first.written[0];
      const n1 = s.calls.length;
      recs.d1.push(NOTICE);
      const next = val(await s.ai.firstPass('d1'));
      expect(s.affectCalls.map((c) => [c.model, c.files.length])).toEqual([['fast', 0]]);
      const notice = 'vdr/Notes/Offtake termination notice.pdf — Notice terminating the offtake agreement.';
      expect(s.affectCalls[0].prompt).toContain(notice);
      const lockUp = 'Lock-up ratio differs between the credit agreement and the term sheet';
      expect(s.affectCalls[0].prompt).toContain(`BEGIN DOCUMENT TEXT ${f1}\n${lockUp}\nEND DOCUMENT TEXT ${f1}`);
      expect(s.affectCalls[0].prompt).toContain(
        'BEGIN DOCUMENT TEXT i2\nPoint 2 of the finance documents is in order\nEND DOCUMENT TEXT i2',
      );
      // an item with a finding is the finding's business
      expect(s.affectCalls[0].prompt).not.toContain('The lock-up ratio is the same');
      // i8: no word in common with the notice, but the fast model saw the link. It still comes out satisfied, so it is
      // a pass; the only one, so in a sample pool under five, where all are sampled: the standard model confirms it
      const point8 = 'Point 8 of the finance documents is in order';
      expect(
        s.calls.slice(n1).map((c) => [
          c.model,
          itemsIn(c)
            .map((it) => it.text)
            .join(),
        ]),
      ).toEqual([
        ['fast', point8],
        ['standard', point8],
      ]);
      expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']);
      expect(sentNames(s.verifyCalls[1])).toEqual(
        expect.arrayContaining([
          'Credit Agreement.pdf',
          'Term sheet (signed).pdf',
          'Offtake termination notice.pdf',
        ]),
      ); // the finding's own documents and the new one
      // the re-check asks only whether it stands: no reason nobody reads
      expect(s.verifyCalls.every((c) => !c.prompt.includes('"why"'))).toBe(true);
      expect(next.marked).toEqual([f1]);
      expect(s.announced).toContain(f1);
      // marked, and not a word of it changed
      expect(await findingData(s.repo, f1)).toMatchObject({
        updated: true,
        updatedWhy: 'Offtake termination notice.pdf arrived',
        status: 'open',
        reviewed: null,
        body: [
          ['The draft sets it at 1.25x.', { cite: 1, before: ' ' }],
          ['The term sheet has 1.30x.', { cite: 2, before: ' ' }],
        ],
      });
      // a finding that still stands is left alone
      stands = true;
      recs.d1.push(doc(31, 'Offtake side letter.pdf', { summary: 'Side letter to the offtake agreement.' }));
      val(
        await s.repo.transaction({
          writes: [
            {
              kind: 'finding',
              id: f1,
              data: { ...(await findingData(s.repo, f1)), updated: false, updatedWhy: '' },
              expectedRev: 2,
            },
          ],
        }),
      );
      const v = s.verifyCalls.length;
      expect(val(await s.ai.firstPass('d1')).marked).toEqual([]);
      expect((await findingData(s.repo, f1)).updated).toBe(false);
      // the fast model sees it stands: the standard model is not asked
      expect(s.verifyCalls.slice(v).map((c) => c.model)).toEqual(['fast']);
    },
  );

  it(
    'a response on a question linked to a finding goes with its reassessment, named as ' +
      'a response and not cited as a document',
    async () => {
      const body = ['The response to Q12 confirms 1.25x was agreed. [^absent] The draft says the same. [^1]'];
      const s = setup((c) => ({ body, sources: [quoted({ doc: tag(c, FA), page: 14 })] }));
      await deal(s.repo);
      await finding(s.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      val(
        await question(s.repo, 'q_12', {
          n: 12,
          text: 'Which lock-up ratio was agreed?',
          response: 'The agreed ratio is 1.25x;\nthe term sheet is out of date.',
          respondedBy: 'Sponsor counsel',
          responded: '2026-11-10',
          linkedFinding: 'f_1',
        }),
      );
      val(
        await question(s.repo, 'q_13', { n: 13, text: 'Not answered yet', response: '  ', linkedFinding: 'f_1' }),
      );
      val(
        await question(s.repo, 'q_14', {
          n: 14,
          text: 'About something else',
          response: 'Unrelated.',
          linkedFinding: 'f_2',
        }),
      );
      val(await question(s.repo, 'q_15', { n: 15, text: 'Linked to nothing', response: 'Also unrelated.' }));
      expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))).toEqual({
        body,
        sources: [quoted({ doc: FA.name, loc: 'p. 14', docId: FA.docId })],
      });
      expect(s.calls[0].prompt).toContain(
        asRecord(
          'q_12',
          [
            'Which lock-up ratio was agreed?',
            'Response to q_12 from Sponsor counsel, 2026-11-10: The agreed ratio is 1.25x;\n' +
              'the term sheet is out of date.',
          ].join('\n'),
        ),
      );
      expect(s.calls[0].prompt).toContain(
        'Take these into account. A response is not a document: refer to it as "response <id>", ' +
          'with the id its question is shown by, and give it no source number.',
      );
      expect(s.calls[0].prompt).not.toMatch(/Q13|Q14|Q15|Unrelated/);
      // a response that was an AI draft from the data room is said to be one, not passed off as received from the firm
      // (no separate "closed internally")
      val(
        await question(s.repo, 'q_16', {
          n: 16,
          text: 'What does the draft set?',
          response: 'The draft sets 1.25x.',
          respondedBy: '[firm name]',
          responded: '2026-11-12',
          linkedFinding: 'f_1',
          provenance: { origin: 'ai', sources: [], actor: 'adoe', at: '2026-11-12T10:00:00.000Z' },
        }),
      );
      val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
      const drafted = 'Response to q_16 (drafted by AI from the data room, not received from anyone), 2026-11-12';
      expect(s.calls.at(-1)!.prompt).toContain(`${drafted}: The draft sets 1.25x.`);
      const none = setup((c) => ({ body: ['Still so. [^1]'], sources: [quoted({ doc: tag(c, FA), page: 14 })] }));
      await deal(none.repo);
      await finding(none.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      val(await none.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
      expect(none.calls[0].prompt).not.toContain('Responses received');
    },
  );

  it('a reassessment shows the model each question by its id, never its number (#1105)', async () => {
    const revenue = qid(3);
    const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }];
    // amounts in rand ("R1.2 billion") are the documents' own words, never a question
    const said = `Revenue fell, per response ${revenue}; the tariff is R1.2 billion and capex R50 million. [^1]`;
    const reply = (c: Call) => ({ body: [said], sources: sources(c) });
    const s = setup(reply);
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', {
      sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
    });
    const fell = {
      n: 3,
      text: 'How did revenue move?',
      response: 'Revenue fell in Q3 2026.',
      linkedFinding: 'f_1',
    };
    val(await question(s.repo, revenue, fell));
    const reassessed = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    const kept = 'Revenue fell, per the response to Q3; the tariff is R1.2 billion and capex R50 million. [^1]';
    expect(reassessed.body).toEqual([kept]);
    const prompt = s.calls[0].prompt;
    expect(prompt).toContain(
      asRecord(revenue, `How did revenue move?\nResponse to ${revenue}: Revenue fell in Q3 2026.`),
    );
    expect(prompt).not.toMatch(/^[QR]\d+:|Response to [QR]\d/m);
  });

  it('a reassessment naming a question id it was not shown is asked again (#1105)', async () => {
    const revenue = qid(3);
    const sources = (c: Call) => [quoted({ doc: tag(c, FA), page: 14 })];
    const said = (n: number) => `Revenue fell, per response ${n === 1 ? qid(99) : revenue}. [^1]`;
    const s = setup((c, n) => ({ body: [said(n)], sources: sources(c) }));
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', {
      sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
    });
    const fell = { n: 3, text: 'How did revenue move?', response: 'Revenue fell.', linkedFinding: 'f_1' };
    val(await question(s.repo, revenue, fell));
    const reassessed = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    expect(reassessed.body).toEqual(['Revenue fell, per the response to Q3. [^1]']);
    expect(s.calls.length).toBe(2);
    expectAskedAgainNaming(s.calls[0].prompt, s.calls[1].prompt, qid(99));
  });

  it.each([
    ['its own thorough model', 'thorough'],
    ['the standard model as its thorough one', 'standard'],
  ])(
    'a reassessment still naming an unshown question id when its tries run out fails, with %s (#1105)',
    async (_label, thorough) => {
      const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }];
      const s = setup((c) => ({ body: [`Revenue fell, per response ${qid(99)}. [^1]`], sources: sources(c) }));
      s.svc.offered = { ...s.svc.offered, thorough };
      await deal(s.repo);
      const cited = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
      await finding(s.repo, 'f_1', 'Revenue below plan', { sources: cited });
      const fell = { n: 3, text: 'How did revenue move?', response: 'Revenue fell.', linkedFinding: 'f_1' };
      val(await question(s.repo, qid(3), fell));
      expect((await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false);
      expect(JSON.stringify(val(await s.repo.get('finding', 'f_1')))).not.toContain(qid(99));
    },
  );

  it('a JSON repair of a reassessment that names a question id it was not shown is never used (#1105)', async () => {
    // the reply cannot be read as JSON; its repair cites the document the reply named, and an unshown question id
    const named = (c: Call) => {
      const doc = new RegExp(`Source: (${LISTED_ID})`).exec(c.prompt)?.[1];
      return { body: [`Revenue fell, per response ${qid(99)}. [^1]`], sources: [{ doc, page: 14 }] };
    };
    const s = setup((c) => `Revenue fell. Source: ${tag(c, FA)}`, undefined, { fix: named });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', {
      sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
    });
    const fell = { n: 3, text: 'How did revenue move?', response: 'Fell.', linkedFinding: 'f_1' };
    val(await question(s.repo, qid(3), fell));
    expect((await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false);
    expect(s.fixCalls.length).toBeGreaterThan(0);
  });

  it(
    'a response on a question linked to no finding is followed through like a new ' +
      'document: the fast model says which findings it could change, and one that no longer stands is marked',
    async () => {
      const shared = new Mem();
      const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
      const s = setup(
        (c) => ({ body: ['Settled by the response to Q12. [^1]'], sources: [{ doc: tag(c, FA), page: 14 }] }),
        undefined,
        {
          shared,
          installId: 'office',
          hears: (_c, n) => ({ affected: n === 1 ? ['f_1 q_12', 'f_2 q_15'] : [] }),
          verify: (c) =>
            c.model === 'fast' && c.prompt.includes('Title: Lock-up differs')
              ? { stands: false }
              : c.model === 'standard'
                ? { stands: false }
                : { stands: true },
        },
      );
      await deal(s.repo);
      await finding(s.repo, 'f_1', 'Lock-up differs', { sources: src });
      await finding(s.repo, 'f_2', 'Hedging not approved', { sources: src });
      await finding(s.repo, 'f_3', 'Closed already', { status: 'closed', sources: src });
      val(
        await question(s.repo, 'q_12', {
          n: 12,
          text: 'Which lock-up ratio was agreed?',
          response: 'The agreed ratio is 1.25x; the term sheet is out of date.',
          respondedBy: 'Sponsor counsel',
          responded: '2026-11-10',
        }),
      );
      val(await question(s.repo, 'q_13', { n: 13, text: 'Not answered yet', response: ' ' }));
      val(
        await question(s.repo, 'q_14', {
          n: 14,
          text: 'Tied to a finding',
          response: 'The app marks that one itself.',
          linkedFinding: 'f_2',
        }),
      );
      val(
        await question(s.repo, 'q_15', {
          n: 15,
          text: 'Has the board approved the hedging?',
          response: 'Not yet.',
        }),
      );
      expect(val(await s.ai.responses('d1'))).toEqual({ heard: ['q_12', 'q_15'], marked: ['f_1'] });
      // one question to the fast model, with no documents: the two responses tied to nothing, and the open findings
      expect(s.hearCalls.length).toBe(1);
      expect(s.hearCalls[0].model).toBe('fast');
      expect(s.hearCalls[0].files).toEqual([]);
      expect(s.hearCalls[0].prompt).toContain(
        [
          asRecord(
            'q_12',
            'Which lock-up ratio was agreed?\n' +
              'Response to q_12 from Sponsor counsel, 2026-11-10: ' +
              'The agreed ratio is 1.25x; the term sheet is out of date.',
          ),
          asRecord('q_15', 'Has the board approved the hedging?\nResponse to q_15: Not yet.'),
        ].join('\n'),
      );
      const both = `${asRecord('f_1', 'Lock-up differs')}\n${asRecord('f_2', 'Hedging not approved')}`;
      expect(s.hearCalls[0].prompt).toContain(`${both}\n`);
      expect(s.hearCalls[0].prompt).toContain('Reply as JSON: {"affected": ["<finding id> <question id>"]}');
      expect(s.hearCalls[0].prompt).not.toMatch(/Q\d|Tied to a finding|Closed already/);
      // each finding it named was looked at with its response beside it, by the fast model first; only the one that
      // doubted went to the standard model
      const firstResponse = (c: { prompt: string }) => /Response to q_\d+[^:]*: (.*)/.exec(c.prompt)![1];
      expect(s.verifyCalls.map((c) => [c.model, /Title: (.*)/.exec(c.prompt)![1], firstResponse(c)])).toEqual([
        ['fast', 'Lock-up differs', 'The agreed ratio is 1.25x; the term sheet is out of date.'],
        ['standard', 'Lock-up differs', 'The agreed ratio is 1.25x; the term sheet is out of date.'],
        ['fast', 'Hedging not approved', 'The app marks that one itself.'],
      ]);
      // its own linked response, and the one said to bear on it
      expect(s.verifyCalls[2].prompt).toContain('Response to q_15: Not yet.');
      const f = async (id: string) =>
        val(await s.repo.get('finding', id))!.envelope.data as {
          updated?: boolean;
          updatedWhy?: string;
          title: string;
          body: string[];
        };
      // The update identifies the response by id as well as by its wording.
      expect(await f('f_1')).toMatchObject({
        updated: true,
        updatedWhy: 'Response received on Q12',
        updatedOn: { questions: ['q_12'] },
        title: 'Lock-up differs',
        body: ['As written. [^1]'],
      });
      expect(s.usage.at(-1)!.run).toBe('responses');
      expect(
        s.usage
          .at(-1)!
          .calls.map((l) => `${l.kind}/${l.model} ×${l.calls}`)
          .sort(),
      ).toContain('affects/fast ×1');
      // asked again, nothing is new: no model is asked. Another PC on the deal knows it too.
      const before = s.svc.calls.length;
      expect(val(await s.ai.responses('d1'))).toEqual({ heard: [], marked: [] });
      expect(s.svc.calls.length).toBe(before);
      const home = setup(() => ({}), undefined, { shared, installId: 'home', repo: s.repo });
      expect(val(await home.ai.responses('d1'))).toEqual({ heard: [], marked: [] });
      expect(home.svc.calls.length).toBe(0);
      // when a person reassesses the finding, the response that set it off is read with it, though the question is
      // tied to nothing
      val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
      const counsel = 'Response to q_12 from Sponsor counsel, 2026-11-10';
      expect(s.calls.at(-1)!.prompt).toContain(
        `${counsel}: The agreed ratio is 1.25x; the term sheet is out of date.`,
      );
      expect(s.calls.at(-1)!.prompt).not.toContain('Has the board approved the hedging?');
      // a response reworded is a new response; one left as it was is not
      val(
        await s.repo.transaction({
          writes: [
            {
              kind: 'question',
              id: 'q_15',
              data: {
                id: 'q_15',
                dealId: 'd1',
                n: 15,
                text: 'Has the board approved the hedging?',
                response: 'Approved on November 3.',
              },
              expectedRev: 1,
            },
          ],
        }),
      );
      expect(val(await s.ai.responses('d1')).heard).toEqual(['q_15']);
      expect(s.hearCalls.length).toBe(2);
      expect(s.hearCalls[1].prompt).not.toContain('Which lock-up ratio was agreed?');
    },
  );
});

describe('text the model writes is kept as given, edge spaces and tabs included', () => {
  it('a reassessment keeps its paragraphs as written', async () => {
    const written = [' The draft still has 1.25x. [^1]', '\tThe term sheet has 1.30x. [^2]'];
    const s = setup((c) => ({
      body: written,
      sources: [quoted({ doc: tag(c, FA), page: 14 }), quoted({ doc: tag(c, TS), page: 3 })],
    }));
    await deal(s.repo);
    const sources = [
      { doc: FA.name, loc: 'p. 14', docId: FA.docId },
      { doc: TS.name, loc: 'p. 3', docId: TS.docId },
    ];
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources });
    expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(written);
  });
});
