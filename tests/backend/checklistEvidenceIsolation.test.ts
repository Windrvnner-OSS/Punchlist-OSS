// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { makeIsolateAwayItems } from '../../src/backend/checklistEvidence';
import { requiredChecklistRead } from '../../src/backend/checklistReadPolicy';
import type { Seen } from '../../src/backend/ownReads';
import { doc } from './reviewKit';

it('isolates only affected owners with available selections, in item order', async () => {
  const held = { id: 'held', text: 'Confirm the signed agreement' };
  const retry = { id: 'retry', text: 'Confirm the issued permit' };
  const untouched = { id: 'untouched', text: 'Confirm the license' };
  const [agreement, permit, license] = [doc(1, 'Agreement.pdf'), doc(2, 'Permit.pdf'), doc(3, 'License.pdf')];
  const readFor = new Map([held, retry, untouched].map(({ id }) => [id, new Set(['earlier'])]));
  const isolated = new Set<string>();
  const own = new Map([[held.id, [agreement]], [retry.id, [permit]], [untouched.id, [license]]]);
  const away = new Set([agreement.docId]);
  const ask = vi.fn(async () => new Map<string, Seen>([[retry.id, { kind: 'ok', where: [] }]]));
  const isolate = makeIsolateAwayItems({ readFor, ask, holdReason: () => 'Agreement.pdf could not be read' });
  const part = [held, retry, untouched];
  const options = { own, isolated, attempt: requiredChecklistRead.attempt, continueChosen: true };

  expect(await isolate(part, [agreement, permit], 'fast', options, new Map())).toEqual(new Map());
  expect(isolated.size).toBe(0);
  const replies = await isolate(part, [agreement, permit], 'fast', options,
    new Map([[untouched.id, away], [retry.id, away], [held.id, away]]));
  expect([...replies.keys()]).toEqual([held.id, retry.id]);
  expect(replies.get(held.id)).toMatchObject({ kind: 'weak', away: true });
  expect(replies.get(retry.id)).toEqual({ kind: 'ok', where: [] });
  expect([...isolated]).toEqual([held.id, retry.id]);
  expect([...readFor.keys()]).toEqual([untouched.id]);
  expect(ask).toHaveBeenCalledExactlyOnceWith([retry], [permit], 'fast', { ...options, track: true, batch: undefined });
});
