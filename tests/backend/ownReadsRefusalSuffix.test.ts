// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistRun, type ChecklistRunStop } from '../../src/backend/checklistRunState';
import { checklistWeakWhy, keepChecklistRefusal } from '../../src/backend/checklistRunStop';
import { classify } from '../../src/backend/modelError';
import { readOwnChain, type Seen } from '../../src/backend/ownReads';
import { doc } from './reviewKit';

it('withholds a prefix verdict after a refusal skips required evidence, keeping the completed peer', async () => {
  const agreement = doc(1, 'Agreement.pdf');
  const amendment = doc(2, 'Amendment.pdf');
  const interrupted = { id: 'interrupted', text: 'Check the amended terms' };
  const completed = { id: 'completed', text: 'Check the original signature' };
  const candidate = { id: 'candidate', text: 'Look for supporting terms' };
  const own = new Map([
    [interrupted.id, [agreement, amendment]],
    [completed.id, [agreement]],
    [candidate.id, [agreement, amendment]],
  ]);
  const error = classify({ provider: 'claude', status: 403, text: 'Account blocked' });
  if (!error) throw new Error('Expected a classified refusal.');
  const refusal = Object.assign(error, { provider: 'claude', model: 'standard' });
  const receipts = new Map<string, Set<string>>();
  const pass: Seen = { kind: 'ok', where: [{ doc: agreement.name, docId: agreement.docId, loc: 'p. 1' }] };
  const rows = [interrupted, completed, candidate];
  const read = (items: typeof rows, requireComplete: boolean) => {
    const stop: ChecklistRunStop = { keep: () => {} };
    return checklistRun.run(stop, () => readOwnChain(
      items, own, 1, new Map(), receipts, async (asked, docs) => {
        for (const { id } of asked) receipts.set(id, new Set(docs.map(({ docId }) => docId)));
        keepChecklistRefusal(refusal, 'standard');
        return new Map(asked.map(({ id }) => [id, pass]));
      }, requireComplete,
    ));
  };
  const seen = await read([interrupted, completed], true);
  const optional = await read([candidate], false);

  expect(seen.get(completed.id)).toEqual(pass);
  expect(optional.get(candidate.id)).toEqual(pass);
  expect(receipts).toEqual(new Map(rows.map(({ id }) => [id, new Set([agreement.docId])])));
  const verdict = seen.get(interrupted.id);
  expect(verdict?.kind).toBe('weak');
  if (verdict?.kind !== 'weak') throw new Error('Expected the interrupted verdict to remain unsettled.');
  expect(verdict).toHaveProperty('interruptedPrefix', pass);
  expect(checklistWeakWhy(refusal, verdict)).toBe('Amendment.pdf: claude (standard): Account blocked');
});
