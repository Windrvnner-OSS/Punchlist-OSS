import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { ask, doc, FA, searchFor, setup, val, type Call, quoted, tag } from './aiKit';
import { holdUntil } from './reviewKit';
import { describe, it, expect, vi } from 'vitest';
import { currentStopSignal } from '../../src/backend/signInToken';
import { stopCut } from '../../src/backend/stopCut';
import {
  citedSearchReply,
  said,
  twoTurns,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('a kept conversation', () => {
  it(
    'a kept conversation citing a document it opened before, since gone, keeps its answer and drops that citation ' +
      '(#1162)',
    async () => {
      const GONE = `doc_${'9'.repeat(24)}`;
      const cites = (c: Call) =>
        c.prompt.includes('And the margin?') || c.prompt.includes('Put the whole answer right')
          ? { text: `The margin was 2.25% in ${GONE}. [^1]`, sources: [quoted({ doc: GONE, page: 2 })] }
          : twoTurns(c);
      const s = setup(citedSearchReply, undefined, { talks: true, turn: cites });
      const one = val(await s.ai.answer(ask('What is the lock-up?')));
      const thread = {
        ...one.thread!,
        opened: [...one.thread!.opened, { dealId: 'd1', docId: GONE, listed: true }],
      };
      const later = { history: said(['What is the lock-up?']), thread };
      const two = await s.ai.answer(ask('And the margin?', later));
      expect(two).toMatchObject({ ok: true });
      expect(val(two).text).toContain('The margin was 2.25%');
      expect(val(two).sources).toEqual([]);
      expect(val(two).thread!.opened).toContainEqual({ dealId: 'd1', docId: GONE, listed: true });
    },
  );
});

it('stops a search helper in flight and answers from the earlier evidence', async () => {
  const records = [FA, ...Array.from({ length: 1_999 }, (_, index) => doc(index + 100, `File ${index}.pdf`))];
  let waiting = false;
  let aborted = false;
  const s = setup(
    () => ({ text: '', sources: [] }),
    { d1: records },
    {
      turn: (call, turn) =>
        turn === 1
          ? searchFor('Credit Agreement')
          : { text: 'The document is available. [^1]', sources: [quoted({ doc: tag(call, FA), page: 1 })] },
    },
  );
  const complete = s.svc.complete.bind(s.svc);
  s.svc.complete = async (input, ...rest) => {
    if (input.model !== 'fast') return complete(input, ...rest);
    const signal = currentStopSignal();
    waiting = true;
    return new Promise((resolve, reject) => {
      const fallback = setTimeout(() => resolve(JSON.stringify({ text: '', sources: [] })), 300);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(fallback);
          aborted = true;
          reject(stopCut(undefined, signal.reason));
        },
        { once: true },
      );
    });
  };
  const reply = s.ai.answer({
    ...ask('Check the file.'),
    attachments: [{ doc: FA.name, docId: FA.docId }],
    runId: 'stoppable',
  });
  await holdUntil(() => waiting);
  await s.ai.stop!('stoppable');
  expect(await reply).toMatchObject({ ok: true });
  expect(aborted).toBe(true);
  expect(s.turns.at(-1)?.prompt).toContain('Stopped before this finished');
});
