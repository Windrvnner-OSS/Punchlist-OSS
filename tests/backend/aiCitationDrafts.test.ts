import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { fenced } from './fence';
import { markedAgainst } from './comparisonFixture';
import { deal, doc, FA, sentNames, setup, TS, val, type Call, quoted, tag, finding } from './aiKit';
import { describe, it, expect, vi } from 'vitest';
import { SERVICE } from '../../src/control';
import {
  question,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('drafts, reassessments, the brief, the import layout and whether an answer addresses a question', () => {
  it('a draft is found only with a document behind it', async () => {
    const text = 'The credit agreement sets it at 1.25x. [^1]';
    const found = setup((c) => ({
      status: 'found',
      text: [[{ sentence: 'The credit agreement sets it at 1.25x.', cites: [1] }]],
      sources: [quoted({ doc: tag(c, FA), page: 14 })],
    }));
    const draft = val(
      await found.ai.draft({
        dealId: 'd1',
        questionId: 'q_1',
        questionText: 'Confirm the lock-up ratio.',
      }),
    );
    expect(draft).toEqual({
      status: 'found',
      text,
      sources: [quoted({ doc: 'Credit Agreement.pdf', loc: 'p. 14', docId: FA.docId })],
    });
    // routed: not the model the person chose for conversations
    expect(found.calls.map((c) => c.model)).toEqual(['standard']);
    for (const reply of [
      { status: 'none' },
      { status: 'found', text: [[{ sentence: 'It is 1.25x.', absent: true }]], sources: [] },
      {
        status: 'found', text: [[{ sentence: 'It is 1.25x.', cites: [1] }]],
        sources: [quoted({ doc: FA.docId, page: 999 })],
      },
    ])
      expect(
        val(
          await setup((_call, attempt) =>
            attempt > 1 && reply.sources?.length === 0 ? { status: 'none' } : reply,
          ).ai.draft({
            dealId: 'd1',
            questionId: 'q_1',
            questionText: 'Confirm the lock-up ratio.',
          }),
        ),
      ).toEqual({ status: 'none', text: '', sources: [] });
    const empty = setup(() => ({}), {});
    expect(val(await empty.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'x' })).status).toBe('none');
    expect(empty.calls.length).toBe(0);
  });

  it('a draft is asked for under 29,490 characters, and one that runs over is sent back to be cut down', async () => {
    const s = setup((_c, n) =>
      n === 1
        ? { status: 'found', text: [[{ sentence: 'x'.repeat(31_000), absent: true }]], sources: [] }
        : { status: 'found', text: [[{ sentence: 'Shorter.', absent: true }]], sources: [] },
    );
    await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' });
    expect(s.calls[0].system ?? s.calls[0].prompt).toMatch(/29,490 characters/);
    expect(s.calls.length).toBe(2);
    expect(s.calls[1].prompt).toMatch(/"text" must be under 29,490 characters/);
  });

  const title =
    'a draft or a reassessment resting only on a blackline ' +
    'not shown to be against this deal’s draft is not offered';

  it(title, async () => {
    const BLU = doc(88, 'Credit Agreement (blackline).pdf', {
      summary: 'Lock-up ratio changes.', relations: markedAgainst(FA),
    });
    const only = setup(
      (c) => ({
        status: 'found', text: [[{ sentence: 'It is 1.10x.', cites: [1] }]],
        sources: [{ doc: tag(c, BLU), page: 2 }],
      }),
      { d1: [FA, BLU] },
    );
    expect(
      val(await only.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' })),
    ).toEqual({ status: 'none', text: '', sources: [] });
    const both = setup(
      (c) => ({
        status: 'found',
        text: [[{ sentence: 'It is 1.25x, and moved from 1.10x.', cites: [1, 2] }]],
        sources: [
          { doc: tag(c, FA), page: 14 },
          { doc: tag(c, BLU), page: 2 },
        ],
      }),
      { d1: [FA, BLU] },
    );
    expect(
      val(await both.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' }))
        .status,
    ).toBe('found');
    const re = setup((c) => ({ body: ['It moved from 1.10x. [^1]'], sources: [{ doc: tag(c, BLU), page: 2 }] }), {
      d1: [FA, BLU],
    });
    await deal(re.repo);
    await finding(re.repo, 'f_1', 'Lock-up differs', {
      sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
    });
    const r = await re.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(!r.ok && r.error.kind).toBe('failed');
  });

  it(
    'a reassessment reads the finding’s own documents with the standard model, and ' + 'comes back as paragraphs',
    async () => {
      const body = ['The draft still has 1.25x. [^1]', 'The term sheet has 1.30x. [^2]'];
      const s = setup((c) => ({
        body,
        sources: [quoted({ doc: tag(c, FA), page: 14 }), quoted({ doc: tag(c, TS), page: 3 })],
      }));
      await deal(s.repo);
      await finding(s.repo, 'f_1', 'Lock-up differs', {
        sources: [
          { doc: FA.name, loc: 'p. 14', docId: FA.docId },
          { doc: TS.name, loc: 'p. 3', docId: TS.docId },
        ],
      });
      expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))).toEqual({
        body,
        sources: [
          quoted({ doc: FA.name, loc: 'p. 14', docId: FA.docId }),
          quoted({ doc: TS.name, loc: 'p. 3', docId: TS.docId }),
        ],
      });
      expect(s.calls.map((c) => c.model)).toEqual(['standard']);
      expect(s.calls[0].prompt).toContain('Title: Lock-up differs');
      const none = await s.ai.reassess({ dealId: 'd1', findingId: 'f_9' });
      expect(!none.ok && none.error.kind).toBe('notFound');
    },
  );

  it(
    'the deal memo groups related findings into risks and writes each key risk up from ' +
      'its findings’ documents',
    async () => {
      const isRate = (c: Call) => c.prompt.startsWith('Rate each of these open findings');
      const isGroup = (c: Call) => c.prompt.startsWith('These are the open findings on a deal, each with');
      const isRisk = (c: Call) => c.prompt.includes('Write up this risk on the deal');
      const isSummary = (c: Call) => c.prompt.includes('Write the summary of a deal memo');
      const risk = (advise: (n: number) => boolean) => {
        let n = 0;
        return (c: Call) => ({
          paragraphs: [
            'Draft 3 sets the lock-up at 1.25x over six months, f_2 says. [^1] ' +
              'The signed term sheet has 1.30x over twelve. [^2]' +
              (advise(++n) ? ' The lenders should insist on 1.30x. [^absent]' : ''),
          ],
          sources: [quoted({ doc: tag(c, FA), page: 14 }), quoted({ doc: tag(c, TS), page: 3 })],
        });
      };
      const make = async (write: (c: Call) => unknown) => {
        const s = setup((c) =>
          isRate(c)
            ? {
                ratings: [
                  { id: 'f_1', rating: 'High' },
                  { id: 'f_2', rating: 'Medium' },
                  { id: 'f_3', rating: 'Low' },
                ],
              }
            : isGroup(c)
              ? {
                  risks: [
                    { title: 'Distribution terms differ from the term sheet (f_1)', findings: ['f_1', 'f_2'] },
                  ],
                }
              : isRisk(c)
                ? write(c)
                : isSummary(c)
                  ? { paragraphs: ['A project. [^1]'], sources: [] }
                  : 'I cannot say',
        );
        await deal(s.repo);
        await finding(s.repo, 'f_1', 'Lock-up ratio differs', {
          body: ['1.25x against 1.30x. [^1]'],
          sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
        });
        await finding(s.repo, 'f_2', 'Test period is shorter', {
          workstream: 'Financial',
          body: ['Six months against twelve. [^1]'],
          sources: [{ doc: TS.name, loc: 'p. 3', docId: TS.docId }],
        });
        await finding(s.repo, 'f_3', 'Notice address differs');
        val(
          await question(s.repo, 'q_12', {
            n: 12,
            text: 'Which lock-up ratio was agreed?',
            response: 'The agreed ratio is 1.25x.',
            respondedBy: 'Sponsor counsel',
            responded: '2026-11-10',
            linkedFinding: 'f_1',
          }),
        );
        return s;
      };
      const s = await make(risk(() => false));
      const m = val(await s.ai.memo!('d1'));
      // one risk of the two open findings named, no id in its words; the finding no group named is a risk of its own,
      // not written up
      expect(m.risks).toEqual([
        {
          title: 'Distribution terms differ from the term sheet',
          findings: ['f_1', 'f_2'],
          body: [
            'Draft 3 sets the lock-up at 1.25x over six months, this finding says. [^1] ' +
              'The signed term sheet has 1.30x over twelve. [^2]',
          ],
          sources: [
            quoted({ doc: FA.name, loc: 'p. 14', docId: FA.docId }),
            quoted({ doc: TS.name, loc: 'p. 3', docId: TS.docId }),
          ],
        },
        { title: 'Notice address differs', findings: ['f_3'] },
      ]);
      const asked = s.calls.filter(isRisk);
      expect(asked.length).toBe(1);
      expect(asked[0].model).toBe('standard');
      expect(asked[0].prompt).toContain('- Lock-up ratio differs (Legal): 1.25x against 1.30x.');
      expect(asked[0].prompt).toContain('- Test period is shorter (Financial): Six months against twelve.');
      expect(asked[0].prompt).toContain('no next steps');
      // answered replies are not shown: no response, question or responder reaches the write-up
      for (const t of [
        'The agreed ratio is 1.25x',
        'Which lock-up ratio was agreed',
        'Sponsor counsel',
        'Q12',
        'response to',
      ])
        expect(asked[0].prompt).not.toContain(t);
      // the findings' own documents are read
      expect(sentNames(asked[0])).toEqual(expect.arrayContaining([FA.name, TS.name]));
      // a write-up is kept as the model wrote it, whatever words it uses: nothing is sent back for saying what
      // lenders should do
      const said = await make(risk(() => true));
      const kept = val(await said.ai.memo!('d1')).risks![0];
      expect(kept.body![0]).toContain('The lenders should insist on 1.30x.');
      expect(said.calls.filter(isRisk).map((c) => c.model)).toEqual(['standard']);
    },
  );

  it(
    'the thorough model is a fallback only: it is asked after the standard model has ' + 'failed twice, and once',
    async () => {
      const good = (c: Call) => ({ body: ['Still 1.25x. [^1]'], sources: [quoted({ doc: tag(c, FA), page: 14 })] });
      for (const bad of ['I am sorry, I cannot', { body: [] }, { text: 'not the shape asked for' }]) {
        const once = setup((c, n) => (n === 1 ? bad : good(c)));
        await deal(once.repo);
        await finding(once.repo, 'f_1', 'Lock-up differs', {
          sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
        });
        // one failure: the standard model again, not a dearer one
        expect(val(await once.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(['Still 1.25x. [^1]']);
        expect(once.calls.map((c) => c.model)).toEqual(['standard', 'standard']);
        // what could be read is sent back with what is wrong with it; what could not be read at all is simply asked
        // again
        const replied = `${once.calls[0].prompt}\n\nYou replied:\n`;
        const sent = once.calls[1].prompt;
        const body = typeof bad === 'object' && 'body' in bad;
        if (body) expect(sent.startsWith(replied) && fenced('{"body":[]}').test(sent)).toBe(true);
        else expect(sent).toBe(once.calls[0].prompt);
        const twice = setup((c, n) => (n <= 2 ? bad : good(c)));
        await deal(twice.repo);
        await finding(twice.repo, 'f_1', 'Lock-up differs', {
          sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
        });
        expect(val(await twice.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual([
          'Still 1.25x. [^1]',
        ]);
        expect(twice.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
        expect(twice.calls[2].prompt).toBe(twice.calls[0].prompt);
      }
      const never = setup(() => 'no');
      await deal(never.repo);
      await finding(never.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      const r = await never.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
      expect(!r.ok && r.error).toEqual({
        kind: 'failed',
        message: `${SERVICE}’s reply could not be read`,
        cause: expect.stringMatching(/JSON|reply/),
      });
      expect(never.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
      const down = setup(() => {
        const e: any = new Error('ECONNREFUSED');
        e.code = 'unreachable';
        throw e;
      });
      await deal(down.repo);
      await finding(down.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      const d = await down.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
      expect(!d.ok && d.error.kind).toBe('unreachable');
      expect(down.calls.length).toBe(1); // a service that is down is not a reason to try a dearer model
    },
  );

  it(
    'the brief is written by the standard model, links only to findings that exist, and ' +
      'is not asked for again until a finding changes',
    async () => {
      const said = [
        'The {lock-up mismatch|f_1} matters most. [^1]',
        'Also {something else|f_1}.',
        'A third paragraph.',
        'A fourth.',
        'A fifth.',
        'A sixth, with {a late one|f_200}.',
      ];
      const s = setup(() => ({ paragraphs: said }));
      await deal(s.repo);
      expect(val(await s.ai.dealBrief('d1'))).toEqual({ paragraphs: [] });
      expect(s.calls.length).toBe(0); // no findings: nothing to say, nothing asked
      await finding(s.repo, 'f_1', 'Lock-up differs');
      await finding(s.repo, 'f_2', 'Closed already', { status: 'closed' });
      // a deal's worth of open findings (#1222)
      for (let n = 3; n <= 200; n++) await finding(s.repo, `f_${n}`, `Open finding ${n}`);
      const b = val(await s.ai.dealBrief('d1'));
      // every paragraph the model wrote is kept (#1222), links to findings among the 200 open ones included
      expect(b.paragraphs).toEqual([
        'The {lock-up mismatch|f_1} matters most.',
        'Also {something else|f_1}.',
        'A third paragraph.',
        'A fourth.',
        'A fifth.',
        'A sixth, with {a late one|f_200}.',
      ]);
      expect(s.calls[0].model).toBe('standard');
      expect(s.calls[0].files).toEqual([]);
      expect(s.calls[0].prompt).toContain('BEGIN DOCUMENT TEXT f_1\n(Legal): Lock-up differs');
      expect(s.calls[0].prompt).not.toContain('Closed already');
      val(await s.ai.dealBrief('d1'));
      expect(s.calls).toHaveLength(1);
      val(
        await s.repo.transaction({
          writes: [
            {
              kind: 'finding',
              id: 'f_1',
              data: {
                id: 'f_1',
                dealId: 'd1',
                title: 'Lock-up differs',
                workstream: 'Legal',
                status: 'open',
                body: ['Rewritten.'],
                sources: [],
              },
              expectedRev: 1,
            },
          ],
        }),
      );
      val(await s.ai.dealBrief('d1'));
      expect(s.calls.length).toBe(2);
      const thinBrief = setup((_c, n) => (n === 1 ? { paragraphs: [] } : { paragraphs: ['One.'] }));
      await deal(thinBrief.repo);
      await finding(thinBrief.repo, 'f_1', 'Lock-up differs');
      expect(val(await thinBrief.ai.dealBrief('d1')).paragraphs).toEqual(['One.']);
      expect(thinBrief.calls[1].prompt).toMatch(fenced('{"paragraphs":[]}'));
      expect(thinBrief.calls[1].prompt).toContain('That cannot be used: "paragraphs" has no paragraphs in it.');
      const twice = setup((_c, n) => (n === 1 ? 'no' : { paragraphs: ['One.'] }));
      await deal(twice.repo);
      await finding(twice.repo, 'f_1', 'Lock-up differs');
      expect(val(await twice.ai.dealBrief('d1')).paragraphs).toEqual(['One.']);
      expect(twice.calls.map((c) => c.model)).toEqual(['standard', 'standard']);
      const thrice = setup((_c, n) => (n <= 2 ? 'no' : { paragraphs: ['One.'] }));
      await deal(thrice.repo);
      await finding(thrice.repo, 'f_1', 'Lock-up differs');
      expect(val(await thrice.ai.dealBrief('d1')).paragraphs).toEqual(['One.']);
      expect(thrice.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
    },
  );
});

it('escalates a no-answer correction after a malformed draft', async () => {
  const s = setup((_call, attempt) => attempt === 1
    ? { status: 'found', text: [[{ sentence: 'Missing evidence.' }]], sources: [] }
    : { status: 'none' });
  const result = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the ratio?' }));
  expect(result).toEqual({ status: 'none', text: '', sources: [] });
  expect(s.calls.map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
  expect(s.calls[1].prompt).toContain('text[0][0]');
});
