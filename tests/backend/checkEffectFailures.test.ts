import { expect, it, vi } from 'vitest';
import { CheckStreams } from '../../src/backend/checkStream';
import type { RLine } from '../../src/backend/rounds';
import { SharedFirstStream } from '../../src/backend/sharedFirstStream';
import { fixture, holdSharedStage } from './sharedFolderAdapterKit';
import { checkLines, deal, Mem, val } from './reviewKit';
import { pendingReadback } from './pendingReadback';
import { open, refuseCompletion } from './checkWritesKit';

const effectFailure = 'north model-a: provider receipt read interrupted';

it.each(['say', 'retry', 'poll'] as const)('keeps a committed check when effect inspection fails in %s', (phase) => {
  const { folder: shared, privateFolder: local, shared: directory } = fixture();
  const writes = vi.spyOn(shared, 'publishExclusiveBytes');
  const refusal = phase === 'retry' ? holdSharedStage(directory, 'ENOSPC') : undefined;
  const folders = { shared, local, binding: 'team' };
  let fail = phase === 'say';
  const effects = () => {
    if (fail) {
      fail = false;
      throw new Error(effectFailure);
    }
    return [];
  };
  const stream = new CheckStreams<RLine>(folders, 'pc', () => '2026-12-09T00:00:00Z', effects);
  const say = () => stream.say('deal', { pc: 'pc' });
  if (phase === 'retry') {
    try {
      expect(say).toThrow('ENOSPC');
    } finally {
      refusal?.mockRestore();
    }
    stream.lines('deal');
    const id = stream.delivery('deal')!.saves[0].id;
    fail = true;
    expect(stream.retry('deal', id)).toMatchObject({
      status: 'committed', delivery: { saves: [{ effect: 'projection', cause: effectFailure }] },
    });
  } else {
    expect(say).not.toThrow();
    if (phase === 'poll') {
      fail = true;
      expect(stream.lines('deal')).toHaveLength(1);
    }
    expect(stream.delivery('deal')?.saves).toMatchObject([{ effect: 'projection', cause: effectFailure }]);
  }
  expect(stream.lines('deal')).toHaveLength(1);
  expect(writes).toHaveBeenCalledTimes(phase === 'retry' ? 2 : 1);
  expect(shared.list().filter((name) => name.startsWith('check.'))).toHaveLength(1);
});

it('commits a first pass without classifying an effect inspection exception as a folder fault', async () => {
  const shared = new Mem();
  const { ai, repo } = open(shared, new Mem(), { id: 'office', owns: () => true });
  const inspect = vi.spyOn(SharedFirstStream.prototype, 'effectStatus');
  inspect.mockImplementationOnce(() => { throw new Error(effectFailure); });
  await deal(repo);
  try {
    expect(await ai.firstPass('d1')).toMatchObject({ ok: true });
    expect(checkLines(shared).filter((row) => row.full)).toHaveLength(1);
  } finally {
    inspect.mockRestore();
    await ai.close();
  }
});

it('returns the provider effect error from ai.retryCheckSave after commit', async () => {
  const { folder: shared, privateFolder: local, shared: directory } = fixture();
  const writes = vi.spyOn(shared, 'publishExclusiveBytes');
  const refusal = refuseCompletion(directory);
  const { ai, repo } = open(shared, local, { id: 'office', owns: () => true });
  await deal(repo);
  expect((await ai.firstPass('d1').finally(() => refusal.mockRestore())).ok).toBe(false);
  const id = val(await ai.checked!('d1')).delivery!.saves[0].id;
  writes.mockClear();
  const inspect = vi.spyOn(SharedFirstStream.prototype, 'effectStatus');
  inspect.mockImplementationOnce(() => { throw new Error(effectFailure); });
  try {
    expect(val(await ai.retryCheckSave!('d1', id))).toMatchObject({
      status: 'committed', delivery: { saves: [{ id, effect: 'reports', cause: effectFailure }] },
    });
    expect(writes.mock.calls.filter(([name]) => name.startsWith('check.'))).toHaveLength(1);
    expect(checkLines(shared).filter((row) => row.full)).toHaveLength(1);
  } finally {
    inspect.mockRestore();
    await ai.close();
  }
});

it('refreshes checked status from pending to committed with the exact reports effect error', async () => {
  const shared = new Mem();
  const gate = pendingReadback(shared, '"done":{"items"');
  const { ai, repo } = open(shared, new Mem(), { id: 'office', owns: () => true });
  const retry = vi.spyOn(ai, 'retryCheckSave');
  const inspect = vi.spyOn(SharedFirstStream.prototype, 'effectStatus');
  await deal(repo);
  const work = ai.firstPass('d1');
  try {
    await vi.waitFor(() => expect(gate.names).toHaveLength(1));
    expect(val(await ai.checked!('d1')).delivery?.saves).toMatchObject([{ state: 'checking' }]);
    inspect.mockImplementation(() => { throw new Error(effectFailure); });
    gate.reveal();
    const checked = val(await ai.checked!('d1'));
    expect(checked.at).not.toBeNull();
    expect(checked.delivery?.saves).toMatchObject([{ effect: 'reports', cause: effectFailure }]);
    expect(checkLines(shared).filter((row) => row.full)).toHaveLength(1);
    expect(retry).not.toHaveBeenCalled();
  } finally {
    gate.reveal();
    await work;
    inspect.mockRestore();
    await ai.close();
  }
});
