import { expect, it, vi } from 'vitest';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { sealSave } from '../../src/backend/sealedSave';
import { fixture } from './sharedFolderAdapterKit';

it.each(['check', 'journal', 'change', 'conversation', 'effect'] as const)(
  'keeps %s recovery bytes outside JSON and reopens the exact frame',
  async (kind) => {
    const { adapter, pending, privateFolder, shared } = fixture();
    const sealed = sealSave(kind, 'deal', 'restart', [0], Buffer.from([0, 255, 128, 10]));
    const draft = 'pending-save.restart.json';
    pending.freeze(sealed);
    const state = JSON.parse(privateFolder.read(draft)!);
    expect(state).not.toHaveProperty('bytes');
    const inputPattern = new RegExp(`^pending-save\\.restart\\.${process.pid}-[a-f0-9-]+\\.sealed$`);
    expect(state).toHaveProperty('input', expect.stringMatching(inputPattern));
    expect(privateFolder.readPublishedBytes(state.input)).toEqual(sealed.bytes);
    const reopened = new PendingSaves(privateFolder, shared);
    await reopened.ready;
    expect(reopened.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
    expect(adapter.save(sealed).status).toBe('committed');
    const receipt = `committed-${draft}`;
    expect(JSON.parse(privateFolder.read(receipt)!).input).toBe(state.input);
    expect(adapter.retire(sealed.saveId, () => false, () => sealed.bytes)).toBe(false);
    expect(reopened.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
    expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
    expect(JSON.parse(privateFolder.read(receipt)!)).not.toHaveProperty('input');
    expect(privateFolder.list()).toEqual([receipt]);
  },
);

it('sweeps only unreserved private inputs from dead writers', async () => {
  const { pending, privateFolder, shared } = fixture();
  await pending.ready;
  const suffix = 'a1b2c3d4-1111-4111-8111-111111111111.sealed';
  const dead = (id: string) => `pending-save.${id}.2147483647-${suffix}`;
  const live = `pending-save.live.${process.pid}-${suffix}`;
  const sealed = sealSave('check', 'deal', 'keep', [0], Buffer.from('source'));
  pending.freeze(sealed);
  const draft = 'pending-save.keep.json';
  const state = JSON.parse(privateFolder.read(draft)!);
  privateFolder.writeDurable(draft, JSON.stringify({ ...state, input: dead('keep') }));
  privateFolder.writeDurable('committed-pending-save.broken.json', '{');
  for (const name of [dead('orphan'), dead('keep'), dead('broken'), live]) {
    privateFolder.publishExclusiveBytes(name, sealed.bytes);
  }
  const reopened = new PendingSaves(privateFolder, shared);
  await reopened.ready;
  expect(privateFolder.list()).not.toContain(dead('orphan'));
  expect(privateFolder.list()).toEqual(expect.arrayContaining([dead('keep'), dead('broken'), live]));
  expect(reopened.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
});

it('keeps the winning sidecar when a competing freeze reserves the same save ID', () => {
  const { pending, privateFolder, shared } = fixture();
  const other = new PendingSaves(privateFolder, shared);
  const winner = sealSave('check', 'deal', 'race', [0], Buffer.from('winner'));
  const loser = sealSave('check', 'deal', 'race', [0], Buffer.from('loser'));
  const publish = privateFolder.publishExclusiveBytes;
  vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementationOnce((name, bytes) => {
    publish(name, bytes);
    other.freeze(winner);
  });

  expect(() => pending.freeze(loser)).toThrow(/Recovery already exists/);
  expect(pending.get(winner.saveId)?.sealed.bytes).toEqual(winner.bytes);
  const state = JSON.parse(privateFolder.read('pending-save.race.json')!);
  expect(privateFolder.list().sort()).toEqual(['pending-save.race.json', state.input].sort());
});

it('finishes retiring the draft and input after a crash following the digest receipt', async () => {
  const { adapter, pending, privateFolder, shared } = fixture();
  await pending.ready;
  const sealed = sealSave('change', 'deal', 'retirement', [0], Buffer.from('retained'));
  const draft = 'pending-save.retirement.json';
  const receipt = `committed-${draft}`;
  const old = pending.freeze(sealed);
  const input = 'pending-save.retirement.2147483647-a1b2c3d4-1111-4111-8111-111111111111.sealed';
  privateFolder.publishExclusiveBytes(input, sealed.bytes);
  privateFolder.writeDurable(draft, JSON.stringify({ ...JSON.parse(privateFolder.read(draft)!), input }));
  privateFolder.removeDurable(old.input!);
  expect(adapter.save(sealed).status).toBe('committed');
  const removal = vi.spyOn(privateFolder, 'removeDurable').mockImplementationOnce(() => {
    throw new Error('interrupted after writing receipt');
  });
  expect(() => adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toThrow(/interrupted/);
  removal.mockRestore();
  expect(privateFolder.list()).toEqual(expect.arrayContaining([draft, input, receipt]));
  const reopened = new PendingSaves(privateFolder, shared);
  await reopened.ready;
  expect(privateFolder.list()).toEqual([receipt]);
  expect(reopened.get(sealed.saveId)).toBeNull();
});
