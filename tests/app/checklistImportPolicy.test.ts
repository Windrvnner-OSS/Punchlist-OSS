// @vitest-environment node
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { hostedPolicy } from '../../src/app/catalogPolicy';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { recoveryApp } from './recoveryKit';

const commands = [
  'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  'UndoChecklistImport',
];

it('admits firm checklist import actions without a deal reference or confirmation', async () => {
  const { store } = recoveryApp();
  const peer = createCatalogSession(store);
  try {
    for (const name of commands) {
      const policy = hostedPolicy(name);
      expect(policy).toMatchObject({ disposition: 'public' });
      expect(policy?.reference).toBeUndefined();
      expect(peer.describe().find((entry) => entry.name === name)).toMatchObject({ confirms: false });
      expect(await peer.dispatch({ name, input: null })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
    expect(hostedPolicy('ApplyChecklistImport')?.writeAction).toBe(true);
    expect(hostedPolicy('UndoChecklistImport')).toBeDefined();
    expect(describeCatalog().some(({ name }) => name === 'BringInList')).toBe(true);
  } finally {
    peer.dispose();
  }
});
