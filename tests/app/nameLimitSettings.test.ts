// Editing the control file's `limits.titleMax`, `limits.dealNameMax` and `limits.folderLabelMax` changes the longest
// title, deal name and folder label a person can give.
import { describe, expect, it, vi } from 'vitest';
import { CreateDeal, AddFolders } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { recoveredName } from '../../src/app/recovered';
import { make } from './conversationsKit';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, titleMax: 80, dealNameMax: 50, folderLabelMax: 25 };
  return { ...actual, control: { ...actual.control, limits } };
});

const dealId = 'd_01HPRBFXXXXXXXXXXXXXXXXXXX';
const folder = (label: string) => ({ path: 'C:\\Deals\\vdr', label, files: 1, size: '0.1 GB' });

describe('the longest title, name and label', () => {
  it('holds a finding title to limits.titleMax', () => {
    const made = (title: string) => CreateFinding.input.safeParse({ dealId, title, workstream: 'Legal' }).success;
    expect(made('t'.repeat(80))).toBe(true);
    expect(made('t'.repeat(81))).toBe(false);
  });
  it('counts the added Project prefix against the configured deal name limit', async () => {
    const { store } = make();
    try {
      await store.boot();
      const create = (name: string) => store.dispatch(CreateDeal, { name, folders: [] });
      expect(await create('a'.repeat(42))).toMatchObject({ ok: true });
      expect(await create('b'.repeat(43))).toMatchObject({ ok: false, error: { kind: 'rejected' } });
      expect(await create(`Project ${'c'.repeat(42)}`)).toMatchObject({ ok: true });
      expect(Object.values(store.get().deals).map(({ name }) => name)).toEqual([
        `Project ${'a'.repeat(42)}`, `Project ${'c'.repeat(42)}`,
      ]);
    } finally {
      await store.quiesce();
      store.dispose();
    }
  });
  it('fits a recovered copy’s name within limits.dealNameMax', () => {
    const long = recoveredName(`Project ${'W'.repeat(200)}`);
    expect(long).toHaveLength(50);
    expect(long.endsWith(' (recovered)')).toBe(true);
  });
  it('holds a folder label to limits.folderLabelMax', () => {
    const made = (label: string) => CreateDeal.input.safeParse({ name: 'Liberty', folders: [folder(label)] }).success;
    expect(made('x'.repeat(25))).toBe(true);
    expect(made('x'.repeat(26))).toBe(false);
    expect(AddFolders.input.safeParse({ dealId, folders: [folder('x'.repeat(26))] }).success).toBe(false);
  });
});
