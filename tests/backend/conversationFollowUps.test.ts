// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealConversation } from '../../src/backend/conversationSave';
import { publishedName } from '../../src/backend/sealedSave';
import { resultValue } from '../../src/domain/result';
import type { KeptMessage } from '../../src/ports';
import { fixture } from './sharedFolderAdapterKit';

const ready = () => true;

it.each(['taken', 'suggestions'] as const)(
  'recovers an untouched follow-up after a crash during %s even when the reply text did not change',
  async (interrupted) => {
    const { folder, privateFolder, shared } = fixture();
    const other = interrupted === 'taken' ? 'suggestions' : 'taken';
    const open = () => conversationLog({
      shared: folder, local: privateFolder, binding: shared, user: () => 'reader',
      install: { id: 'writer', owns: () => true },
    });
    const key = 'deal:d1:c1';
    const pending: KeptMessage = {
      id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01',
    };
    const original = open();
    resultValue(await original.save(key, [pending]));
    const event = original.savedEvent(pending)!;
    resultValue(await original.save(key, [{ ...pending, state: 'done', replaces: event }], 'reader', {
      dealId: 'd1', taken: ['When is payment due?'], suggestions: [{ id: 'q1', text: 'Is the facility committed?' }],
    }));
    original.close();

    const recovered = open();
    await recovered.load();
    const [job] = recovered.followUps!();
    expect(job).toMatchObject({ replaces: event, message: { state: 'done', text: '' } });
    expect(job.input).toMatchObject({ dealId: 'd1', taken: ['When is payment due?'] });
    const failed = vi.fn(async () => { throw new Error('interrupted during model call'); });
    await expect(recovered.dispatchFollowUp!(job.id, interrupted, failed, ready)).rejects.toThrow('interrupted');
    expect(recovered.followUpStatus!(job.id, interrupted)).toEqual({
      kind: 'held', cause: 'interrupted during model call',
    });
    recovered.close();

    const restarted = open();
    await restarted.load();
    expect(restarted.followUpStatus!(job.id, interrupted)).toEqual({
      kind: 'held', cause: 'An earlier run failed after starting and its outcome was not verified.',
    });
    const untouched = vi.fn(async () => ({ kind: 'applied' as const }));
    expect(await restarted.dispatchFollowUp!(job.id, other, untouched, ready)).toBe(true);
    expect(await restarted.dispatchFollowUp!(job.id, interrupted, failed, ready)).toBe(false);
    expect(await restarted.dispatchFollowUp!(job.id, other, untouched, ready)).toBe(false);
    expect(untouched).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    restarted.close();
  },
);

it('keeps a completion visible but holds its follow-up until the exact pending version verifies', async () => {
  const { folder, privateFolder, shared } = fixture();
  const options = { shared: folder, local: privateFolder, binding: shared, user: () => 'reader' };
  const writer = conversationLog({ ...options, install: { id: 'writer', owns: () => true } });
  const key = 'deal:d1:c1';
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  const predecessor = sealConversation('reader', key, pending.at, [{ message: pending }], 1);
  const replaces = { id: predecessor.events[0].id, digest: predecessor.sealedDigest };
  resultValue(await writer.save(key, [{ ...pending, state: 'done', text: 'Answer', replaces }], 'reader', {
    dealId: 'd1', taken: ['When is payment due?'], suggestions: [],
  }));
  const [job] = writer.followUps!();
  const tookQuestions = vi.fn(async () => ({ kind: 'applied' as const }));
  expect(resultValue(await writer.load())[key].map(({ text }) => text)).toEqual(['Answer']);
  expect(writer.followUpStatus!(job.id, 'taken').kind).toBe('held');
  expect(await writer.dispatchFollowUp!(job.id, 'taken', tookQuestions, ready)).toBe(false);

  folder.publishExclusiveBytes(publishedName(predecessor), predecessor.bytes);
  await writer.load();
  const copy = conversationLog({ ...options, install: { id: 'copy', owns: () => true } });
  await copy.load();
  expect(await copy.dispatchFollowUp!(job.id, 'taken', tookQuestions, ready)).toBe(false);
  expect(await writer.dispatchFollowUp!(job.id, 'taken', tookQuestions, ready)).toBe(true);
  expect(tookQuestions).toHaveBeenCalledTimes(1);
  writer.close();
  copy.close();
});

it('holds a follow-up when the exact predecessor is an already completed AI reply', async () => {
  const { folder, privateFolder, shared } = fixture();
  const writer = conversationLog({
    shared: folder, local: privateFolder, binding: shared, user: () => 'reader',
    install: { id: 'writer', owns: () => true },
  });
  const key = 'deal:d1:c1';
  const done: KeptMessage = { id: 'reply', role: 'ai', state: 'done', text: 'Original', at: '2026-01-01' };
  resultValue(await writer.save(key, [done]));
  resultValue(await writer.save(key, [{ ...done, text: 'Correction', replaces: writer.savedEvent(done)! }], 'reader', {
    dealId: 'd1', taken: ['When is payment due?'], suggestions: [],
  }));
  const [job] = writer.followUps!();
  expect(resultValue(await writer.history(key))[0].supersededBy).toEqual([job.message.event]);
  expect(writer.followUpStatus!(job.id, 'taken').kind).toBe('held');
  const dispatch = vi.fn(async () => ({ kind: 'applied' as const }));
  expect(await writer.dispatchFollowUp!(job.id, 'taken', dispatch, ready)).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
});

it('does not claim when the account changes during dispatch proof checks', async () => {
  const { folder, privateFolder, shared } = fixture();
  let person = 'reader';
  let switchOnProof = false;
  const writer = conversationLog({
    shared: folder, local: privateFolder, binding: shared, user: () => person,
    install: { id: 'writer', owns: () => {
      if (switchOnProof) person = 'other';
      return true;
    } },
  });
  const key = 'deal:d1:c1';
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  resultValue(await writer.save(key, [pending]));
  const replaces = writer.savedEvent(pending)!;
  resultValue(await writer.save(key, [{ ...pending, state: 'done', text: 'Answer', replaces }], 'reader', {
    dealId: 'd1', taken: ['When is payment due?'], suggestions: [],
  }));
  const [job] = writer.followUps!();
  const dispatch = vi.fn(async () => ({ kind: 'applied' as const }));
  switchOnProof = true;
  const claimed = await writer.dispatchFollowUp!(job.id, 'taken', dispatch, ready);

  expect(person).toBe('other');
  expect(claimed).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  switchOnProof = false;
  person = 'reader';
  expect(writer.followUpStatus!(job.id, 'taken').kind).toBe('ready');
  expect(await writer.dispatchFollowUp!(job.id, 'taken', dispatch, ready)).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  writer.close();
});

async function releasedJob() {
  const { folder, privateFolder, shared } = fixture();
  const open = () => conversationLog({
    shared: folder, local: privateFolder, binding: shared, user: () => 'reader',
    install: { id: 'writer', owns: () => true },
  });
  const writer = open();
  const key = 'deal:d1:c1';
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  resultValue(await writer.save(key, [pending]));
  resultValue(await writer.save(key, [{ ...pending, state: 'done', replaces: writer.savedEvent(pending)! }], 'reader', {
    dealId: 'd1', taken: ['When is payment due?'], suggestions: [],
  }));
  return { writer, open, folder, privateFolder, id: writer.followUps!()[0].id };
}

const refuse = async () => ({ kind: 'refused' as const, cause: new Error('Account changed') });

it('keeps old claims and attempts across reopen and gives one contender the next generation', async () => {
  const { writer, open, folder, privateFolder, id } = await releasedJob();
  const sharedWrites = vi.spyOn(folder, 'publishExclusiveBytes');
  const localWrites = vi.spyOn(privateFolder, 'publishExclusiveBytes');
  await writer.dispatchFollowUp!(id, 'taken', refuse, ready);
  expect(writer.followUpStatus!(id, 'taken')).toEqual({
    kind: 'ready', cause: expect.stringContaining('Account changed'),
  });
  const [claim, claimBytes] = sharedWrites.mock.calls[0];
  const [attempt, attemptBytes] = localWrites.mock.calls[0];
  writer.close();
  const left = open();
  const right = open();
  try {
    await left.load();
    await right.load();
    const run = vi.fn(async () => ({ kind: 'applied' as const }));
    const results = await Promise.all([
      left.dispatchFollowUp!(id, 'taken', run, ready),
      right.dispatchFollowUp!(id, 'taken', run, ready),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(folder.readPublishedBytes(claim)).toEqual(claimBytes);
    expect(privateFolder.readPublishedBytes(attempt)).toEqual(attemptBytes);
    expect(left.followUpStatus!(id, 'taken')).toEqual({ kind: 'done' });
  } finally {
    left.close();
    right.close();
  }
});

it.each([false, true])('holds with both causes if the receipt write throws (placed: %s)', async (placed) => {
  const { writer, privateFolder, id } = await releasedJob();
  const publish = privateFolder.publishExclusiveBytes.bind(privateFolder);
  vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementation((name, bytes) => {
    if (name.endsWith('.released')) {
      if (placed) publish(name, bytes);
      throw new Error('Receipt storage failed');
    }
    return publish(name, bytes);
  });
  try {
    await expect(writer.dispatchFollowUp!(id, 'taken', refuse, ready)).rejects.toThrow();
    expect(writer.followUpStatus!(id, 'taken')).toEqual({
      kind: 'held', cause: expect.stringMatching(/(?=.*Account changed)(?=.*Receipt storage failed)/),
    });
    expect(await writer.dispatchFollowUp!(id, 'taken', refuse, ready)).toBe(false);
  } finally {
    writer.close();
  }
});

it('does not use a release receipt itself to trigger a fresh model run on every poll', async () => {
  const { writer, id } = await releasedJob();
  vi.useFakeTimers();
  const notify = vi.fn();
  const unwatch = writer.watch(notify);
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(notify).toHaveBeenCalled();
    await writer.dispatchFollowUp!(id, 'taken', refuse, ready);
    notify.mockClear();
    await vi.advanceTimersToNextTimerAsync();
    await vi.advanceTimersToNextTimerAsync();
    expect(notify).not.toHaveBeenCalled();
    expect(writer.followUpStatus!(id, 'taken').kind).toBe('ready');
  } finally {
    unwatch();
    writer.close();
    vi.useRealTimers();
  }
});

it('holds a reserved follow-up with the exact shared claim read-back denial', async () => {
  const { writer, folder, id } = await releasedJob();
  const read = folder.readPublishedBytes.bind(folder);
  const publish = folder.publishExclusiveBytes.bind(folder);
  let claim: string | undefined;
  vi.spyOn(folder, 'publishExclusiveBytes').mockImplementation((name, bytes) => {
    publish(name, bytes);
    claim = name;
  });
  vi.spyOn(folder, 'readPublishedBytes').mockImplementation((name) => {
    if (name === claim) throw Object.assign(new Error('Exact shared read denial'), {
      code: 'EACCES', provider: 'Example provider', model: 'example-model',
    });
    return read(name);
  });
  const run = vi.fn(async () => ({ kind: 'applied' as const }));
  try {
    await writer.dispatchFollowUp!(id, 'taken', run, ready).catch((error) => expect(error).toBeInstanceOf(Error));
    expect(run).not.toHaveBeenCalled();
    expect(writer.followUpStatus!(id, 'taken')).toEqual({
      kind: 'held', cause: expect.stringMatching(/^Example provider \(example-model\): .*: Exact shared read denial$/),
    });
  } finally {
    writer.close();
  }
});
