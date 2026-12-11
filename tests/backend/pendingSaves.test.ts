import { expect, it } from 'vitest';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { sealSave } from '../../src/backend/sealedSave';
import { fixture, save } from './sharedFolderAdapterKit';

it.each(['check', 'journal', 'change', 'conversation'] as const)(
  'stores %s recovery as exact binary outside the state across restart',
  (kind) => {
    const { pending, privateFolder, shared } = fixture();
    const sealed = sealSave(kind, 'deal', 'binary', [1], Buffer.from([0, 255, 128, 254]));
    const saved = pending.freeze(sealed);
    pending.update(saved, 'pending');

    const state = JSON.parse(privateFolder.read('pending-save.binary.json') ?? 'null');
    expect(state).not.toHaveProperty('bytes');
    expect(state.input).toMatch(/^pending-save\.binary\..+\.sealed$/);
    expect(privateFolder.readPublishedBytes(state.input)).toEqual(sealed.bytes);
    expect(new PendingSaves(privateFolder, shared).get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
  },
);

it('cleans unreserved input left by a stopped writer without removing reserved input', async () => {
  const { pending, privateFolder, shared } = fixture();
  const sealed = save();
  const frozen = pending.freeze(sealed);
  const reserved = frozen.input.replace(`.${process.pid}-`, '.2147483647-');
  privateFolder.publishExclusiveBytes(reserved, sealed.bytes);
  const draft = 'pending-save.save-0.json';
  const state = JSON.parse(privateFolder.read(draft) ?? 'null');
  privateFolder.writeDurable(draft, JSON.stringify({ ...state, input: reserved }));
  privateFolder.removeDurable(frozen.input);
  const orphan = 'pending-save.interrupted.2147483647-a1b2c3d4-1111-4111-8111-111111111111.sealed';
  const live = orphan.replace('2147483647', String(process.pid));
  privateFolder.publishExclusiveBytes(orphan, sealed.bytes);
  privateFolder.publishExclusiveBytes(live, sealed.bytes);

  const reopened = new PendingSaves(privateFolder, shared);
  await reopened.ready;
  expect(privateFolder.readPublishedBytes(orphan)).toBeNull();
  expect(privateFolder.readPublishedBytes(live)).toEqual(sealed.bytes);
  expect(reopened.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
});

it('removes the binary and draft only when retirement has a durable receipt', () => {
  const { adapter, privateFolder } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  expect(adapter.retire(sealed.saveId, () => false, () => sealed.bytes)).toBe(false);
  const input = privateFolder.list().find((name) => name.endsWith('.sealed'));
  expect(input).toBeDefined();
  expect(privateFolder.readPublishedBytes(input!)).toEqual(sealed.bytes);
  expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
  expect(privateFolder.list()).toEqual(['committed-pending-save.save-0.json']);
});

it('finishes cleanup after a stopped writer persisted retirement but did not remove the draft', async () => {
  const { adapter, privateFolder, shared } = fixture();
  const sealed = save();
  const { save: committed } = adapter.save(sealed);
  const input = committed.input.replace(`.${process.pid}-`, '.2147483647-');
  privateFolder.publishExclusiveBytes(input, sealed.bytes);
  privateFolder.removeDurable(committed.input);
  const draft = 'pending-save.save-0.json';
  const receipt = 'committed-pending-save.save-0.json';
  const state = JSON.parse(privateFolder.read(receipt) ?? 'null');
  privateFolder.writeDurable(draft, JSON.stringify({ ...state, input, status: 'pending' }));
  privateFolder.writeDurable(receipt, JSON.stringify({ ...state, input, retiredDigest: sealed.sealedDigest }));

  const reopened = new PendingSaves(privateFolder, shared);
  await reopened.ready;
  expect(reopened.get(sealed.saveId)).toBeNull();
  expect(privateFolder.list()).toEqual([receipt]);
});
