// @vitest-environment node
import { expect, it } from 'vitest';
import type { CheckLine } from '../../src/backend/ai';
import { checklistFirstPass } from '../../src/backend/checklistSettlement';

const item = { id: 'agreement', text: 'Confirm the signed agreement' };
const line: CheckLine = { v: 1, at: '2026-01-01', result: 'ok', text: item.text, docs: ['departed'] };

it('does not revisit a result from this run when its source has left', () => {
  const latest = new Map([[item.id, { ...line, run: 'current' }]]);
  expect(checklistFirstPass(latest, new Set(), new Set(), 'current').why(item)).toBeNull();
  expect(checklistFirstPass(latest, new Set(), new Set(), 'next').why(item)).toBe('gone');
});

it('does not reopen a finding with changed wording before it syncs', () => {
  const lineWithFinding: CheckLine = { ...line, result: 'finding', finding: 'finding-1', text: 'Prior wording' };
  const latest = new Map([[item.id, lineWithFinding]]);
  const first = checklistFirstPass(latest, new Set(), new Set(), 'current');
  expect(first.owned(item)).toBe(false);
  expect(first.why(item)).toBeNull();
});
