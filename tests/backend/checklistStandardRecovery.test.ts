// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistReplySettler } from '../../src/backend/checklistEvidence';
import type { HandfulOptions, Seen } from '../../src/backend/ownReads';
import { items } from './arrivalEvidenceKit';
import { nineSources } from './ownReadsKit';

it('keeps continuation independent of hold across Standard, correction and Thorough', async () => {
  const rows = items.slice(0, 2);
  const chosen = new Map(rows.map(({ id }) => [id, nineSources]));
  const attempt = { holdBeforeAsk: false, onReplyLoss: 'legacy-empty' as const };
  const policy = { attempt, continueChosen: true, requireComplete: false };
  const asks: { model: string; options: HandfulOptions }[] = [];
  const settle = checklistReplySettler({
    standard: 'standard', thorough: 'thorough', standardRoom: () => undefined, readFor: new Map(),
    ask: async (asked, _docs, model, options) => {
      asks.push({ model, options });
      return new Map(asked.map(({ id }, index): [string, Seen] => [id, asks.length <= 3
        ? { kind: 'weak', why: 'No verdict', unasked: asks.length === 1 && index === 0 }
        : { kind: 'none', need: 'Signed agreement' }]));
    },
  });
  await settle(rows, nineSources, true, chosen, policy);
  expect(asks.map(({ model }) => model)).toEqual(['standard', 'standard', 'standard', 'thorough']);
  for (const { options } of asks) {
    expect(options).toMatchObject({ track: true, chosen, attempt, continueChosen: true });
    expect(options.own).toBeUndefined();
  }
  expect(asks[2].options.redo?.has(rows[1].id)).toBe(true);
  expect(asks[3].options.fix).toBe(false);
});
