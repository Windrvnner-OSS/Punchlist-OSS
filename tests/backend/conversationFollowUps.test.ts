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
    recovered.close();

    const restarted = open();
    await restarted.load();
    const untouched = vi.fn(async () => {});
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
  const tookQuestions = vi.fn(async () => {});
  expect(resultValue(await writer.load())[key].map(({ text }) => text)).toEqual(['Answer']);
  expect(writer.followUpStatus!(job.id, 'taken')).toBe('held');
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
  expect(writer.followUpStatus!(job.id, 'taken')).toBe('held');
  const dispatch = vi.fn(async () => {});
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
  const dispatch = vi.fn(async () => {});
  switchOnProof = true;
  const claimed = await writer.dispatchFollowUp!(job.id, 'taken', dispatch, ready);

  expect(person).toBe('other');
  expect(claimed).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  switchOnProof = false;
  person = 'reader';
  expect(writer.followUpStatus!(job.id, 'taken')).toBe('ready');
  expect(await writer.dispatchFollowUp!(job.id, 'taken', dispatch, ready)).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  writer.close();
});
