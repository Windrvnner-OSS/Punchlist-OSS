// @vitest-environment node
// A Word draft's tracked changes go whole with it. A request refused as too long lists half of each draft's changes,
// the rest counted, and again, until none is listed, before any document is left out (#1381). Tested at deal scale:
// a 150-page facility agreement draft with 1,000 changed passages beside the deal's other documents.
import { quotedPage } from './citedReplyKit';
import { describe, it, expect } from 'vitest';
import { roomPath } from '../../src/backend/roomPath';
import { tooLong, withFewerChanges, type ChangeShare } from '../../src/backend/limits';
import {
  setup, doc, deal, finding, itemsIn, recordsIn, OK, val, ask, sentNames, clauseChanges, wasLines, isVerifyAsk,
    affectedAs, agentFinds,
  type Call,
} from './reviewKit';

const PASSAGES = 1_000;
/** the most change lines the stand-in service takes in one request: more is refused as too long */
const TAKES = 300;
const DRAFT = doc(60, 'Facility agreement (markup).docx', {
  tracked: PASSAGES, pages: 150, words: ['facility', 'agreement', 'margin', 'ratio'],
});
const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'margin', 'ratio'] });
const TS = doc(2, 'Term sheet.pdf', { pages: 12, words: ['term', 'sheet', 'margin', 'facility', 'ratio'] });
const isCheck = (p: string) => p.includes('Check each of these checklist items');
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const answerAfterSearch = (c: Call) => isTurn(c) && c.prompt.includes('This is turn 1 of')
  ? { tool: 'search', what: 'documents', query: 'facility agreement markup ratio' }
  : { text: 'The ratio is 1.20x.', sources: [] };
/** a stand-in that settles every checklist item it is asked about */
const settles = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
/** a deal's checklist of these items, and the draft's tracked changes */
const checking = (items: { id: string; text: string }[]) => ({
  changes: clauseChanges(PASSAGES), installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
});

/** a service that refuses, as too long, any request that lists more than `TAKES` change lines */
function refusing(s: ReturnType<typeof setup>) {
  const orig = s.svc.complete.bind(s.svc);
  const refused = { n: 0, reads: 0 };
  s.svc.complete = async (input) => {
    if (wasLines(input.prompt).length > TAKES) {
      refused.n++;
      if (input.prompt.startsWith('Documents:')) refused.reads++;
      throw tooLong('too long', 400);
    }
    return orig(input);
  };
  return refused;
}
/** the changes listed after halving 1,000 until no more than `TAKES` are: 1,000, 500, 250 */
const LISTED = 250;
const COUNTED = `  - and ${PASSAGES - LISTED} more changed passages, not listed here.`;

describe("a draft's tracked changes in a request refused as too long", () => {
  it('an answer\'s read lists half the changes, then half again, and sends every document it chose', async () => {
    const s = setup(answerAfterSearch, { d1: [DRAFT, FA, TS] },
      { changes: clauseChanges(PASSAGES) });
    await deal(s.repo); const refused = refusing(s);
    val(await s.ai.answer(ask('What ratio does the facility agreement markup set?')));
    const reads = s.calls.filter((c) => c.prompt.startsWith('Documents:'));
    const last = reads.at(-1)!;
    expect(refused.n).toBe(2);
    expect(sentNames(last)).toContain(DRAFT.name);
    expect(last.files.length).toBe(3);
    expect(wasLines(last.prompt).length).toBe(LISTED);
    expect(last.prompt).toContain(COUNTED);
  });

  it('a check keeps the draft among its documents and settles every item', async () => {
    const items = Array.from({ length: 12 }, (_, k) => ({ id: `c${k + 1}`, text: `Facility point ${k + 1}` }));
    const s = setup(settles, { d1: [DRAFT, FA, TS] }, checking(items));
    await deal(s.repo); const refused = refusing(s);
    const r = val(await s.ai.firstPass('d1'));
    const checks = s.calls.filter((c) => isCheck(c.prompt));
    expect(refused.n).toBeGreaterThan(0);
    expect(r.unsettled).toEqual([]);
    expect(checks.every((c) => sentNames(c).includes(DRAFT.name) && c.files.length === 3)).toBe(true);
    expect(checks.every((c) => wasLines(c.prompt).length === LISTED && c.prompt.includes(COUNTED))).toBe(true);
  });

  it('a re-check of a finding against the new draft lists fewer changes rather than give up', async () => {
    const recs = { d1: [FA, TS] };
    const items = [{ id: 'c1', text: 'Facility agreement ratio is in order' }];
    const s = setup(settles, recs, {
      ...checking(items), affects: (c: Call) => affectedAs(c, 'F1'),
      verify: () => ({ stands: false }),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Ratio differs between the credit agreement and the term sheet',
      { sources: [{ doc: FA.name, docId: FA.docId, loc: 'p. 3' }] });
    val(await s.ai.firstPass('d1'));
    recs.d1.push(DRAFT); const refused = refusing(s);
    const next = val(await s.ai.firstPass('d1'));
    const verifies = s.verifyCalls.filter((c) => isVerifyAsk(c) && sentNames(c).includes(DRAFT.name));
    expect(refused.n).toBeGreaterThan(0);
    expect(verifies.length).toBeGreaterThan(0);
    expect(verifies.every((c) => wasLines(c.prompt).length === LISTED)).toBe(true);
    expect(next.marked).toEqual(['f_1']);
  });

  it('the main session, given the draft, lists fewer changes in its turn rather than fail', async () => {
    const s = setup(() => ({ text: 'The ratio is 1.20x.', sources: [] }), { d1: [DRAFT, FA, TS] },
      { changes: clauseChanges(PASSAGES) });
    await deal(s.repo); const refused = refusing(s);
    const attachments = [{ doc: DRAFT.name, docId: DRAFT.docId }];
    val(await s.ai.answer(ask('What ratio does the facility agreement markup set?', { attachments })));
    const turns = s.calls.filter((c) => isTurn(c) && sentNames(c).includes(DRAFT.name));
    expect(refused.n).toBeGreaterThan(0);
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.every((c) => wasLines(c.prompt).length === LISTED && c.prompt.includes(COUNTED))).toBe(true);
  });

  it('a whole-folder read sends the draft in its batch with fewer changes rather than leave it unread', async () => {
    const draft = { ...DRAFT, rel: `Drafts/${DRAFT.name}` }; const other = { ...FA, rel: `Drafts/${FA.name}` };
    let turn = 0;
    const answer = (c: Call) => {
      if (c.prompt.includes('In what order should they be read?')) return { order: [] };
      if (!isTurn(c)) return { text: '', sources: [] };
      turn++;
      return turn === 1 ? { tool: 'folder', folder: 'Drafts', lookFor: 'the ratio' } : { text: 'ok', sources: [] };
    };
    const s = setup(answer, { d1: [draft, other, TS] }, { changes: clauseChanges(PASSAGES) });
    await deal(s.repo); const refused = refusing(s);
    val(await s.ai.answer(ask('What ratio do the drafts set?')));
    const batches = s.calls.filter((c) => c.prompt.includes('which is being read a batch at a time'));
    expect(refused.n).toBeGreaterThan(0);
    expect(batches.some((c) => sentNames(c).includes(DRAFT.name))).toBe(true);
    expect(batches.every((c) => wasLines(c.prompt).length === LISTED)).toBe(true);
    expect(s.calls.some((c) => c.prompt.includes('too long to send together'))).toBe(false);
  });

  it('a request refused for its documents, not its changes, lists every change again once it sends fewer', async () => {
    const recs = { d1: [DRAFT, FA, TS] };
    const s = setup(() => ({ status: 'none' }), recs, {
      changes: clauseChanges(PASSAGES),
      agent: agentFinds(recs, [recs.d1]),
    });
    await deal(s.repo);
    const complete = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => {
      if (input.prompt.startsWith('Documents:') && (input.files?.length ?? 0) > 2) {
        throw tooLong('too long', 400);
      }
      return complete(input);
    };
    val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What ratio does the draft set?' }));
    const reads = s.calls.filter((call) => call.prompt.startsWith('Documents:'));
    expect(reads).toHaveLength(2);
    const withDraft = reads.find((call) => sentNames(call).includes(DRAFT.name));
    expect(withDraft && wasLines(withDraft.prompt)).toHaveLength(PASSAGES);
  });
});

describe('a draft whose request is refused as too long later in a run', () => {
  it('a turn in a kept conversation starts a new one, then lists fewer changes rather than fail', async () => {
    let turn = 0;
    const answer = (c: Call) => {
      if (!isTurn(c)) return { text: '', sources: [] };
      turn++;
      return turn === 1 ? { tool: 'read', docs: [`vdr/${DRAFT.rel}`] }
        : { text: 'The ratio is 1.20x. [^1]', sources: [quotedPage(DRAFT.docId, 1, '1.20x')] };
    };
    const s = setup(answer, { d1: [DRAFT, FA, TS] }, { changes: clauseChanges(PASSAGES) });
    await deal(s.repo);
    const talked: { conversation?: string; lines: number; refused: boolean }[] = [];
    const converse = s.svc.converse.bind(s.svc);
    s.svc.converse = async (input) => {
      const seen = { conversation: input.conversation, lines: wasLines(input.prompt).length, refused: true };
      talked.push(seen);
      const r = await converse(input);
      seen.refused = false;
      return r;
    };
    refusing(s);
    val(await s.ai.answer(ask('What ratio does the facility agreement markup set?')));
    expect(talked.map((t) => [t.conversation ?? 'new', t.lines, t.refused])).toEqual([
      ['new', 0, false], ['conv_1', PASSAGES, true],
      ['new', PASSAGES, true], ['new', 500, true], ['new', LISTED, false],
    ]);
  });

  it("an answer's second round, with other documents, lists every change again, then fewer", async () => {
    const letter = doc(3, 'Pricing letter.pdf', { words: ['pricing', 'letter', 'fees'] });
    const memo = doc(4, 'Facility memo.pdf', { words: ['facility', 'agreement', 'ratio', 'margin'] });
    const reads = (_c: Call, n: number) => (n === 1 ? { status: 'none', need: ['the pricing letter fees'] }
      : { status: 'found', text: 'The ratio is 1.20x. [^1]', sources: [quotedPage(FA.docId, 1, '1.20x')] });
    // the agent chooses the draft, the credit agreement and the memo first, then the letter for what is still needed
    let finds = 0;
    const agent = (c: Call) => {
      if (/This is turn 1 of/.test(c.prompt)) {
        const names = finds++ === 0 ? [DRAFT, FA, memo] : [letter];
        return { tool: 'read', docs: names.map((r) => roomPath(r)) };
      }
      const [id] = recordsIn(c.prompt).map((m) => m.tag);
      return { items: [{ id, result: 'ok' }] };
    };
    const s = setup(reads, { d1: [DRAFT, FA, memo, letter] },
      { changes: clauseChanges(PASSAGES), width: 3, agent });
    await deal(s.repo); const refused = refusing(s);
    const question = 'What ratio does the facility markup set?';
    val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: question }));
    const second = s.calls.at(-1)!;
    expect(s.calls.length).toBe(2);
    expect(sentNames(second)).toEqual(expect.arrayContaining([DRAFT.name, letter.name]));
    expect(wasLines(second.prompt).length).toBe(LISTED);
    // 1,000 and 500 refused in each round of the read itself (the agent's own look at the draft is refused too)
    expect(refused.reads).toBe(4);
  });

  it('a check handful refused for its documents lists every change again once it sends fewer', async () => {
    const items = Array.from({ length: 12 }, (_, k) => ({ id: `c${k + 1}`, text: `Facility point ${k + 1}` }));
    const s = setup(settles, { d1: [DRAFT, FA, TS] }, checking(items));
    await deal(s.repo); refusing(s);
    const refusesThree = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => {
      if (isCheck(input.prompt) && !input.system?.includes('You are checking a batch') && (input.files?.length ?? 0) > 2) throw tooLong('too long', 400);
      return refusesThree(input);
    };
    const r = val(await s.ai.firstPass('d1'));
    const checks = s.calls.filter((c) => isCheck(c.prompt));
    expect(r.unsettled).toEqual([]);
    expect(checks.map((c) => [sentNames(c), wasLines(c.prompt).length])).toEqual([
      [[FA.name, DRAFT.name], LISTED], [[TS.name], 0],
    ]);
  });
});

describe('a draft beside a document that cannot be opened on this PC', () => {
  it("an answer's read that sends fewer documents keeps its halving: no request is refused again", async () => {
    const wanted = async (_d: string, ids: string[]) => [DRAFT, FA].filter((r) => ids.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) }));
    const s = setup(answerAfterSearch, { d1: [DRAFT, FA, TS] },
      { changes: clauseChanges(PASSAGES), wanted });
    await deal(s.repo); const refused = refusing(s);
    val(await s.ai.answer(ask('What ratio does the facility agreement markup set?')));
    const last = s.calls.filter((c) => c.prompt.startsWith('Documents:')).at(-1)!;
    expect(sentNames(last)).toEqual(expect.arrayContaining([DRAFT.name, FA.name]));
    expect(last.files.length).toBe(2);
    expect(wasLines(last.prompt).length).toBe(LISTED);
    // 1,000 and 500 refused: the shorter list is kept when the document that could not be opened is taken out
    expect(refused.n).toBe(2);
  });
});

describe('the halving of a change list ends', () => {
  /** a request that lists floor(n / 2^halvings) of `n` changes, as send() does, and is always refused as too long */
  const refusedListing = (n: number, sent: number[]) => async (share: ChangeShare) => {
    share.listed = Math.floor(n / 2 ** share.halvings);
    sent.push(share.listed);
    throw tooLong('too long', 400);
  };

  it('a draft of one change is asked once more with none listed, then the refusal stands', async () => {
    const sent: number[] = [];
    await expect(withFewerChanges(refusedListing(1, sent))).rejects.toThrow('too long');
    expect(sent).toEqual([1, 0]);
  });

  it('a request with no draft is not asked again', async () => {
    const sent: number[] = [];
    await expect(withFewerChanges(refusedListing(0, sent))).rejects.toThrow('too long');
    expect(sent).toEqual([0]);
  });
});
