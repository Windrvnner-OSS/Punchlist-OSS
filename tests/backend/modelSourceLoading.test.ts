// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { checklistRun } from '../../src/backend/checklistRunState';
import { modelSourceLoading } from '../../src/backend/modelSourceLoading';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper, type WantedDoc } from '../../src/backend/storeKeeper';

function setup(stage?: 'read' | 'save' | 'sent') {
  const error = Object.assign(new Error('EACCES: local operation denied'), { code: 'EACCES' });
  const fail = () => { throw error; };
  const svc = new StandInService();
  const keeper = new StoreKeeper(svc, {
    read: () => null,
    list: () => [],
    size: () => -1,
    append: () => {},
    write: () => { if (stage === 'save' && svc.uploads) fail(); },
  });
  const wanted: WantedDoc = {
    docId: 'doc_000000000000000000000001',
    name: 'Agreement.pdf',
    read: stage === 'read' ? fail : () => new Uint8Array([1]),
    sent: stage === 'sent' ? fail : undefined,
  };
  const log = vi.fn();
  const { load } = modelSourceLoading({ keeper, docs: { wanted: async () => [wanted] } }, log);
  const run = () => checklistRun.run({ losses: new Map(), keep: () => {} },
    () => load('d1', [wanted], 'standard'));
  return { error, log, run, svc };
}

it.each(['read', 'save', 'sent'] as const)('does not give a local %s failure a provider label', async (stage) => {
  const { error, log, run } = setup(stage);
  await expect(run()).rejects.toBe(error);
  expect(error).not.toHaveProperty('provider');
  expect(error).not.toHaveProperty('model');
  expect(log.mock.calls).toEqual([['sending documents', 'd1', error]]);
});

it.each(['upload', 'list'] as const)('keeps the provider, model and exact text on a failed %s', async (stage) => {
  const { svc, log, run } = setup();
  const message = 'Service refused the request\n  Try again later.';
  vi.spyOn(svc, stage).mockRejectedValue(new Error(message));
  const failure = { message, provider: expect.any(String), model: 'standard' };
  await expect(run()).rejects.toMatchObject(failure);
  expect(log.mock.calls).toEqual([['sending documents', 'd1', expect.objectContaining(failure)]]);
});
