// @vitest-environment node
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { admittedPolicy, hostedPolicy } from '../../src/app/catalogPolicy';
import { createCatalogSession, dispatchCatalog } from '../../src/app/dispatchCatalog';
import { recoveryApp } from './recoveryKit';

const commands = [
  'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  'UndoChecklistImport',
];
const outside = { kind: 'outside' } as const;

it('admits firm checklist import actions without a deal reference or confirmation', async () => {
  const { store } = recoveryApp();
  const peer = createCatalogSession(store, outside);
  try {
    for (const name of commands) {
      const policy = admittedPolicy(name, 'outside');
      expect(policy).toMatchObject({ disposition: 'both' });
      expect(policy?.reference).toBeUndefined();
      expect(hostedPolicy(name)).toBe(policy);
      expect(peer.describe().find((entry) => entry.name === name)).toMatchObject({ confirms: false });
      expect(await peer.dispatch({ name, input: null })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
      const result = await dispatchCatalog(store, { name, input: null }, outside);
      expect(result).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
    expect(hostedPolicy('ApplyChecklistImport')?.writeAction).toBe(true);
    expect(hostedPolicy('UndoChecklistImport')?.hosted).toBe(true);
    expect(describeCatalog('outside').some(({ name }) => name === 'BringInList')).toBe(true);
  } finally {
    peer.dispose();
  }
});
