import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import {
  ask,
  deal,
  FA,
  IM,
  MODEL,
  searching,
  setup,
  TS,
  val,
  type Call,
  flagIds,
  quoted,
  tag,
  storedFindings,
  finding,
} from './aiKit';
import { describe, it, expect, vi } from 'vitest';
import { UNIT_SHAPE } from '../../src/backend/citationUnits';
import { itemsIn, OK } from './reviewKit';
import {
  LIST,
  idOf,
  itemReply,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

/** the asks to fix a reply of a given kind (the stand-in's unreadable picks are sent back to be fixed too) */
const fixesOf = (s: { fixCalls: Call[] }, field: string) =>
  s.fixCalls.filter(
    (c) => c.prompt.split('\n')[0].includes(`"${field}"`) || c.prompt.split('\n')[0].includes(`fields: ${field}`),
  );

describe('the first pass', () => {
  it(
    'a reply that cannot be read is sent back to the model that wrote it, once, to be ' +
      'put right; only if that fails is it a failed run',
    async () => {
      const good = {
        text: [[{ sentence: 'It is 1.25x.', cites: [1] }]], sources: [quoted({ doc: FA.docId, page: 14 })],
      };
      const badReply = 'Here you go: text = It is 1.25x [^1], source D1 page 14';
      const s = searching(() => badReply, 'lock-up ratio', undefined, { fix: () => good });
      const repaired = val(await s.ai.answer(ask('What is the lock-up ratio?', { model: 'fast' })));
      expect(repaired.sources).toEqual([quoted({ doc: 'Credit Agreement.pdf', loc: 'p. 14', docId: FA.docId })]);
      expect(s.calls.length).toBe(1);
      expect(fixesOf(s, 'text').map((c) => [c.model, c.files.length])).toEqual([
        ['fast', 0],
        ['fast', 0],
      // the search helper's reading and the main session's turn: each by the same model, with no documents: a small
      // call
      ]);
      const shape = '{"tool": …}, {"tool_calls": [{"tool": …}, …]}, or '
        + `{"text": ${UNIT_SHAPE}, "sources": […], "offer": {…}}`;
      expect(fixesOf(s, 'text')[1].prompt).toContain(`in this shape: ${shape}`);
      expect(fixesOf(s, 'text')[1].prompt).toContain('Here you go: text = It is 1.25x [^1], source D1 page 14');
      // it is not asked to fix a reply that could be read, however loosely it was written
      const loose = searching(
        () =>
          "```json\n{'text': [[{'sentence': 'It is 1.25x.', 'cites': [1]}]], " +
          "'sources': [{'doc': 'vdr/Credit Agreement.pdf', 'page': 'p. 14',},],}\n```",
        'lock-up ratio',
      );
      expect(val(await loose.ai.answer(ask('What is the lock-up ratio?'))).sources.length).toBe(1);
      expect(fixesOf(loose, 'text').length).toBe(0);
      // the fix fails too: for a person's own choice of model that is the failure; for the backend's it is one
      // failed run of two
      const bad = searching(() => 'no', 'lock-up');
      const a = await bad.ai.answer(ask('lock-up'));
      expect(!a.ok && a.error.kind).toBe('failed');
      expect([bad.calls.length, fixesOf(bad, 'text').length]).toEqual([1, 2]);
      const re = setup(() => 'no');
      await deal(re.repo);
      await finding(re.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      expect((await re.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false);
      expect(re.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
      // the first attempt is sent back to be put right, which is the cheapest cure; the attempts after it are not,
      // so one failure is not paid for three times
      expect(fixesOf(re, 'body').map((c) => c.model)).toEqual(['standard']);
      // a reply that reads but is thin is not something a fix can mend: no fix is asked for
      const thin = setup((c, n) =>
        n === 1 ? { body: [] } : { body: ['Still 1.25x. [^1]'], sources: [quoted({ doc: tag(c, FA), page: 14 })] },
      );
      await deal(thin.repo);
      await finding(thin.repo, 'f_1', 'Lock-up differs', {
        sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
      });
      val(await thin.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
      expect(fixesOf(thin, 'body').length).toBe(0);
      expect(thin.calls.map((c) => c.model)).toEqual(['standard', 'standard']);
    },
  );

  it(
    'replies are read for what they say, not how neatly: loose citations, lists, ids ' +
      'and words are understood, and the rules on what counts still hold',
    async () => {
      // a document by its id, by name or by path; a page as words; one source not in a list; a sheet and cell apart
      const s = searching(
        (c) =>
          'Sure!\n{"text": [[{"sentence": "It is 1.25x.", "cites": [1]}], ['
          + '{"sentence": "The term sheet agrees.", "cites": [2]}, {"sentence": "The model too.", "cites": [3]}, '
          + '{"sentence": "And the memorandum.", "cites": [4]}, {"sentence": "Not this.", "cites": [5]}, '
          + '{"sentence": "Nor this.", "cites": [6]}]], '
          + `"sources": [{"document": "${tag(c, FA)}", "page": "p. 14"}, ` +
          '{"doc": "vdr/Term sheet (signed).pdf", "page": "3-4"}, ' +
          `{"doc": "${tag(c, MODEL)}", "sheet": "Debt", "cell": "B20"}, ` +
          '{"doc": "vdr/Information memorandum.pdf", "page": "7"}, ' +
          `{"doc": "${tag(c, FA)}", "page": "clause 14.2"}, {"doc": "${tag(c, TS)}", "page": 99}], ` +
          '"need": "nothing more"}',
        'lock-up ratio capacity',
      );
      const r = val(await s.ai.answer(ask('What is the lock-up ratio, and the capacity?')));
      expect(r.sources.map((x) => [x.doc, x.loc])).toEqual([
        ['Credit Agreement.pdf', 'p. 14'],
        ['Term sheet (signed).pdf', 'p. 3-4'],
        ['Model v12.xlsx', 'Debt!B20'],
        ['Information memorandum.pdf', 'p. 7'],
      ]);
      // a clause number is still not a page, and a page the document does not have is still not a citation
      expect(r.text).toBe(
        'It is 1.25x. [^1]\n\nThe term sheet agrees. [^2] The model too. [^3] And the memorandum. ' +
          '[^4] Not this. Nor this.',
      );
      // a first pass sent as a bare list, each item by its id (#1162), with results in capitals,
      // and the reply cut off in its last item
      // later calls: the cut item is cut again, one that needed other documents says so again, any other is satisfied
      const laterReply = (c: Call) =>
        itemsIn(c).some((it) => idOf(it.text) === 'b4')
          ? '[{"id": "b4", "result": "fin'
          : itemReply(c, (id) => (id === 'b3' ? { result: 'more', need: 'a permit' } : OK(c)));
      const f = setup(
        (c, n) =>
          n > 1
            ? laterReply(c)
            : `[{"id": "b1", "result": "OK", "where": {"document": "${tag(c, FA)}", ` +
              '"page": "p. 14", "quote": "1.25x"}}, ' +
              '{"id": "b2", "result": " Finding ", "title": "Capacity differs", "workstream": "Commercial", ' +
              '"body": [[{"sentence": "The memorandum says 100 MW.", "cites": [1]}, '
              + '{"sentence": "The model uses 90.", "cites": [2]}]], "next": "Ask.", ' +
              `"sources": ${JSON.stringify([
                quoted({ doc: tag(c, IM), page: '2' }),
                quoted({ doc: tag(c, MODEL), cell: 'Debt!B2' }),
              ])}}, ` +
              '{"id": "b3", "result": "More", "need": ["a permit", "its conditions"]}, {"id": "b4", "result": "fin',
        undefined,
        {
          flags: flagIds(['b1', 'b2', 'b3', 'b4']),
          checklist: () => ({ broad: LIST.broad, product: [], sector: [] }),
        },
      );
      await deal(f.repo);
      const p = val(await f.ai.firstPass('d1'));
      expect((await storedFindings(f.repo)).map((x) => [x.title, x.body, x.sources.length])).toEqual([
        [
          'Capacity differs',
          [
            [
              'The memorandum says 100 MW.',
              { cite: 1, before: ' ' },
              ' The model uses 90.',
              { cite: 2, before: ' ' },
            ],
          ],
          2,
        ],
      ]);
      expect(p.gaps).toEqual([{ id: 'b3', title: 'An insurance advisor report covers the construction period' }]);
      // the item that was cut off is not guessed at: it is asked again, and here never completes
      expect(p.unsettled).toEqual(['b4']);
      // what could be read was kept; only the cut item went round again, alone (parts.ts), and cut off even alone it
      // is not asked again; the item that needs other documents is looked for and settled once more, alone
      expect(f.calls.map((c) => [c.model, itemsIn(c).length])).toEqual([
        ['standard', 4],
        ['standard', 1],
        ['standard', 1],
      ]);
      expect(fixesOf(f, 'items').length).toBe(0);
      // items keyed by id
      const k = setup((c) => ({ items: { b1: OK(c), b2: OK(c) } }), undefined, {
        checklist: () => ({ broad: LIST.broad.slice(0, 2), product: [], sector: [] }),
      });
      await deal(k.repo);
      expect(val(await k.ai.firstPass('d1'))).toEqual({ written: [], gaps: [], unsettled: [], marked: [] });
      expect(k.calls.length).toBe(1);
    },
  );
});
