// @vitest-environment node
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { admittedPolicy, hostedPolicy } from '../../src/app/catalogPolicy';
import { createCatalogSession, dispatchCatalog } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES as all } from '../../src/app/typedNames';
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

it('gives each import and Q&A log command one name and shares undo without claiming add lists', () => {
  const named = ['import items', 'import questions', 'import issues', 'remove issues', 'undo imports', 'log',
    'place edits'];
  const rows = all.filter(({ name }) => named.includes(name));
  expect(rows.map(({ name }) => name).sort()).toEqual([...named].sort());
  expect(rows.find(({ name }) => name === 'import items')).toMatchObject(
    { aliases: ['import item'], entries: commands.slice(0, 4) },
  );
  expect(rows.find(({ name }) => name === 'undo imports')).toMatchObject({
    aliases: ['undo import'], entries: ['PreviewUndoLastImport', 'UndoLastImport', 'UndoChecklistImport'],
  });
  const spoken = rows.flatMap(({ name, aliases }) => [name, ...aliases]);
  expect(new Set(spoken.map((name) => name.toLowerCase())).size).toBe(spoken.length);
  expect(spoken.every((name) => name.split(' ').length <= 2)).toBe(true);
  expect(spoken).not.toContain('add lists');
  const publicNames = describeCatalog('outside').map(({ name }) => name);
  const entries = rows.flatMap(({ entries }): readonly string[] => entries);
  expect(new Set(entries).size).toBe(entries.length);
  expect(entries.every((entry) => publicNames.includes(entry))).toBe(true);
});
