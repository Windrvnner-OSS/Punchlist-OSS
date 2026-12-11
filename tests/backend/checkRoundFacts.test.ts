// @vitest-environment node
import { expect, it } from 'vitest';
import { factsOf, view, type RLine, type RoundDef } from '../../src/backend/rounds';

it.each([false, true])('keeps each winning verdict with its own reason (reverse order: %s)', (reverse) => {
  const plan: RoundDef = {
    id: 'review',
    kind: 'quick',
    by: 'pc-a',
    docs: 'doc-hash',
    docList: [],
    block: 1,
    pieces: [{ key: 'finding:consent' }],
    sample: { percent: 0, least: 0 },
  };
  const at = '2026-12-11T00:00:00.000Z';
  const verdicts: RLine[] = [
    journalVerdict(at, 'pc-b', 'fast', { stands: null, marked: false, reason: 'Consent schedule could not be read.' }),
    journalVerdict(at, 'pc-a', 'fast', { stands: null, marked: false, reason: 'Annex B unread.\nRead failed.' }),
    journalVerdict(at, 'pc-a', 'standard', { stands: null, marked: false, reason: 'Annex B could not be read.' }),
    journalVerdict(at, 'pc-b', 'standard', { stands: false, marked: true }),
  ];
  const log = view([{ at, plan }, ...(reverse ? verdicts.reverse() : verdicts)]);
  expect(factsOf(log, log.rounds.get(plan.id)!).get('finding:consent')).toStrictEqual({
    fast: { stands: null, marked: false, pc: 'pc-a', reason: 'Annex B unread.\nRead failed.' },
    standard: { stands: false, marked: true, pc: 'pc-b' },
  });
});

function journalVerdict(
  at: string,
  pc: string,
  stage: 'fast' | 'standard',
  verdict: Omit<NonNullable<RLine['verified']>['findings'][number], 'finding'>,
): RLine {
  return { at, pc, verified: { round: 'review', stage, findings: [{ finding: 'consent', ...verdict }] } };
}
