import { expect, it, vi } from 'vitest';
import { discardApproved } from '../../src/app/operationControls';
import type { Store } from '../../src/app/store';
import { ok } from '../../src/domain/result';

it('keeps discard approval valid across signed-in spelling variants', async () => {
  const operation = {};
  const store = {
    get: () => ({ user: { name: 'Ann' } }),
    discardCandidate: async () => ok({ operation, revision: 1 }),
    commandAdmission: () => undefined,
  } as unknown as Store;
  const drop = vi.fn(async () => ok(undefined));
  const actors = ['ann', 'ÁNN', ' Ann '];
  for (const actor of actors) {
    expect(await discardApproved(store, 'operation', 1, actor, new Set(), drop)).toEqual(ok(undefined));
  }
  for (const actor of ['Ａｎｎ', undefined]) {
    expect(await discardApproved(store, 'operation', 1, actor, new Set(), drop)).toMatchObject({
      ok: false, error: { kind: 'conflict' },
    });
  }
  expect(drop).toHaveBeenCalledTimes(actors.length);
});
