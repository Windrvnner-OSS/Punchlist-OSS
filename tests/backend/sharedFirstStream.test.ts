import { expect, test, vi } from 'vitest';
import { sha256 } from '../../src/domain/sha256';
import { errorText } from '../../src/domain/result';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { publishedName, sealSave, sealedPayload } from '../../src/backend/sealedSave';
import { SharedFirstStream } from '../../src/backend/sharedFirstStream';
import { fixture, holdSharedStage } from './sharedFolderAdapterKit';

test('a refused save reserves order but only exact retried bytes enter replay after restart', () => {
  const { folder, privateFolder, shared } = fixture();
  const open = () => new SharedFirstStream('check', 'deal', { local: privateFolder, shared: folder, binding: shared });
  const blocked = holdSharedStage(shared, 'ENOSPC');
  const stream = open();
  const source = Buffer.from('original');
  const result = stream.save(source);
  expect(result.status).toBe('refused');
  expect(folder.list()).toEqual([]);
  source.fill(0);
  blocked.mockRestore();

  const reopened = open();
  expect(reopened.refresh().records).toEqual([]);
  const later = reopened.save(Buffer.from('later'));
  expect(later.save.sealed.events[0].order).toBe(result.save.sealed.events[0].order + 1);
  expect(reopened.retry(result.save.sealed.saveId).status).toBe('committed');
  expect(folder.readPublishedBytes(publishedName(result.save.sealed))).toEqual(result.save.sealed.bytes);
  expect(reopened.refresh().records.map((record) => record.saveId)).toEqual([
    result.save.sealed.saveId, later.save.sealed.saveId,
  ]);
});

test('a different scope neither retries nor reads private reservations', () => {
  const { folder, privateFolder, shared } = fixture();
  const options = { local: privateFolder, shared: folder, binding: shared };
  const first = new SharedFirstStream('check', 'first', options);
  const second = new SharedFirstStream('check', 'second', options);
  const blocked = holdSharedStage(shared, 'ENOSPC');
  const refused = first.save(Buffer.from('first'));
  blocked.mockRestore();

  expect(second.refresh().drafts).toEqual([]);
  expect(() => second.retry(refused.save.sealed.saveId)).toThrow(/Missing recovery save/);
  expect(folder.list()).toEqual([]);
});

test('verified ties use event ID and partial bytes never replace known records', () => {
  const { folder, privateFolder, shared } = fixture();
  const stream = new SharedFirstStream('journal', 'deal', { local: privateFolder, shared: folder, binding: shared });
  const later = sealSave('journal', 'deal', 'z', [8], Buffer.from('last'));
  const earlier = sealSave('journal', 'deal', 'a', [8], Buffer.from('first'));
  folder.publishExclusiveBytes(publishedName(later), later.bytes);
  folder.publishExclusiveBytes(publishedName(earlier), earlier.bytes);
  expect(stream.refresh().records.map((save) => save.saveId)).toEqual(['a', 'z']);

  folder.removeDurable(publishedName(earlier));
  folder.publishExclusiveBytes(publishedName(earlier), earlier.bytes.subarray(0, 12));
  const view = stream.refresh();
  expect(view.records.map((save) => save.saveId)).toEqual(['a', 'z']);
  expect(view.evidence).toHaveLength(1);
});

test('a peer keeps verified evidence across a restart with only a partial listing', () => {
  const { folder, privateFolder, shared } = fixture();
  const options = { local: privateFolder, shared: folder, binding: shared };
  const peer = sealSave('journal', 'deal', 'peer', [9], Buffer.from('peer evidence'));
  const name = publishedName(peer);
  folder.publishExclusiveBytes(name, peer.bytes);
  expect(new SharedFirstStream('journal', 'deal', options).refresh().records[0]?.bytes).toEqual(peer.bytes);

  folder.removeDurable(name);
  const recovered = new SharedFirstStream('journal', 'deal', options).refresh();
  expect(recovered.records[0]?.bytes).toEqual(peer.bytes);
  expect(recovered.incomplete).toBe(true);
  expect(folder.list()).toEqual([]);
});

const sharedFirstKinds = ['check', 'journal', 'change'] as const;

test.each(sharedFirstKinds)('keeps a refused %s save outside replay until exact retry', (kind) => {
  const { shared, folder, adapter, privateFolder } = fixture();
  const sealed = sealSave(kind, 'deal', 'refused-save', [1], Buffer.from('keep this input'));
  const refused = holdSharedStage(shared, 'ENOSPC');
  const outcome = adapter.save(sealed);
  expect(outcome.status).toBe('refused');
  expect(errorText(outcome.error)).toContain('ENOSPC');
  expect(folder.list()).toEqual([]);
  refused.mockRestore();

  const pending = new PendingSaves(privateFolder, shared);
  const reopened = new SharedFolderAdapter(folder, pending);
  expect(reopened.poll().records).toEqual([]);
  expect(pending.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
  expect(reopened.checkNow(sealed.saveId).status).toBe('committed');
  expect(folder.readPublishedBytes(publishedName(sealed))).toEqual(sealed.bytes);
});

test.each(['conversation', 'check', 'journal', 'change'] as const)('replays a sealed %s save on a peer', (kind) => {
  const { folder, adapter, privateFolder } = fixture();
  const sealed = sealSave(kind, 'deal', 'peer-save', [2], Buffer.from('committed input'));
  expect(adapter.save(sealed).status).toBe('committed');
  const peer = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, 'peer', 'peer'));
  expect(peer.poll().records.map((record) => record.bytes)).toEqual([sealed.bytes]);
});

test('a failed local recovery listing does not hide verified shared records', () => {
  const { folder, privateFolder, shared } = fixture();
  const stream = new SharedFirstStream('check', 'deal', { local: privateFolder, shared: folder, binding: shared });
  const peer = sealSave('check', 'deal', 'peer', [3], Buffer.from('observation'));
  folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
  vi.spyOn(privateFolder, 'list').mockImplementation(() => { throw Error('local files unavailable'); });
  const view = stream.refresh();
  expect(view.records.map((entry) => entry.saveId)).toEqual(['peer']);
  expect(view.evidence.some(({ error }) => errorText(error).includes('local files unavailable'))).toBe(true);
});

test('startup sweeps abandoned private state temps without deleting the recovery draft', async () => {
  const { privateFolder } = fixture();
  const namespace = sha256('deal');
  const draft = `pending-save-${namespace}.save-test.json`;
  const temp = `${draft}.2147483647-11111111-1111-4111-8111-111111111111.tmp`;
  privateFolder.write(draft, 'recovery');
  privateFolder.write(temp, 'incomplete');
  await new PendingSaves(privateFolder, 'deal', 'deal').ready;
  expect(privateFolder.list()).toEqual([draft]);
});

test('a private write failure holds frozen input in memory without publishing it', () => {
  const { folder, privateFolder, shared } = fixture();
  const stream = new SharedFirstStream('check', 'deal', { local: privateFolder, shared: folder, binding: shared });
  const failure = Object.assign(new Error('Private folder is full'), { code: 'ENOSPC' });
  const denied = vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementation(() => { throw failure; });
  const input = Buffer.from('frozen input');
  expect(() => stream.save(input)).toThrow('Keeping recovery bytes');
  input.fill(0);
  expect(folder.list()).toEqual([]);
  const [held] = stream.refresh().held;
  expect(sealedPayload(held.sealed).toString()).toBe('frozen input');
  expect(errorText(held.error)).toContain('Private folder is full');
  denied.mockRestore();
  expect(stream.retry(held.sealed.saveId).status).toBe('committed');
  expect(stream.refresh().held).toEqual([]);
});

test('keeps unrelated attachment bytes out of the private check cache', () => {
  const { folder, privateFolder, shared } = fixture();
  const attachment = sealSave('journal', 'other-deal', 'attachment', [1], Buffer.from('attachment bytes'));
  folder.publishExclusiveBytes(publishedName(attachment), attachment.bytes);
  const check = new SharedFirstStream('check', 'deal', { shared: folder, local: privateFolder, binding: shared });
  expect(check.refresh().records).toEqual([]);
  expect(privateFolder.list().filter((name) => name.startsWith('verified-save'))).toEqual([]);
});

test('does not reread unchanged committed recovery bytes on each stream poll', () => {
  const { folder, privateFolder, shared } = fixture();
  const stream = new SharedFirstStream('journal', 'deal', { shared: folder, local: privateFolder, binding: shared });
  expect(stream.save(Buffer.from('committed observation')).status).toBe('committed');
  stream.refresh();
  const read = vi.spyOn(privateFolder, 'read');
  expect(stream.refresh().records).toHaveLength(1);
  expect(read.mock.calls.filter(([name]) => name.startsWith('committed-pending-save-'))).toEqual([]);
});
