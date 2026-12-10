import { chained } from '../../src/domain/errors';
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CreateQuestion } from '../../src/app/commands/questions';
import { waitForStep } from '../deadlines';
import { Operation } from '../../src/domain/model';
import { failRecoveryWrite, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

async function statusInterruption(status?: 'closed') {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  await app.store.dispatch(CreateQuestion, { dealId, text: 'Confirm the waiver.' });
  const [question] = Object.values(app.store.get().questions);
  const id = app.store.services.ids.next('op');
  const input = { dealId, questionId: question.id, status: status ?? question.status };
  const operation = Operation.parse({
    id, dealId, command: 'SetQuestionStatus', input, state: 'interrupted',
    startedAt: app.store.services.clock.now(), targets: [question.id], baseRevs: { [question.id]: question.rev },
  });
  const saved = await app.repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] });
  if (!saved.ok) throw chained(saved.error.message, saved.error);
  return { app, operation, rev: saved.value[id] };
}

it('settles an unchanged Retry even when the operation is absent from the window projection', async () => {
  const { app, operation } = await statusInterruption();
  const window = createCatalogSession(app.store);
  const request = { name: 'Retry', input: { opId: operation.id } };
  try {
    expect(app.store.get().ops[operation.id]).toBeUndefined();
    expect(await window.dispatch(request)).toMatchObject({ ok: true, value: { opId: operation.id, unchanged: true } });
    expect(await app.repo.get('op', operation.id)).toMatchObject({
      ok: true, value: { envelope: { data: { state: 'discarded' } } },
    });
    expect(await window.dispatch(request)).toMatchObject({ ok: false });
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});

it('does not overwrite a confirmation flag added during unchanged Retry settlement', async () => {
  const { app, operation, rev } = await statusInterruption();
  const transact = app.repo.transaction.bind(app.repo);
  const state = app.store.get();
  Object.assign(state.ops, { [operation.id]: operation });
  const held = holdRecoveryWrite(app, (tx) => operationWrite(tx, operation.command, 'discarded'));
  const window = createCatalogSession(app.store);
  const retry = window.dispatch({ name: 'Retry', input: { opId: operation.id } });
  try {
    await waitForStep(held.entered, 'the operation write to reach the recovery barrier');
    const input = { ...operation.input as object, confirmationRequired: true };
    expect(await transact({
      writes: [{ kind: 'op', id: operation.id, data: { ...operation, input }, expectedRev: rev }],
    })).toMatchObject({ ok: true });
    held.release();
    expect(await retry).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(await app.repo.get('op', operation.id)).toMatchObject({
      ok: true, value: { envelope: { data: { state: 'interrupted', input } } },
    });
  } finally {
    held.release();
    await retry;
    app.store.closing();
    await app.repo.close();
  }
});

it.each(['Retry', 'DiscardOperation'])('%s clears an interruption already discarded elsewhere', async (name) => {
  const { app, operation: op } = await statusInterruption();
  Object.assign(app.store.get().ops, { [op.id]: op });
  const recorded = await app.repo.get('op', op.id);
  if (!recorded.ok || !recorded.value) throw new Error('Expected a durable interruption');
  expect(await app.repo.transaction({
    writes: [{ kind: 'op', id: op.id, expectedRev: recorded.value.rev, data: { ...op, state: 'discarded' } }],
  })).toMatchObject({ ok: true });
  const writes = vi.spyOn(app.repo, 'transaction');
  try {
    const window = createCatalogSession(app.store);
    expect(await window.dispatch({ name, input: { opId: op.id } })).toMatchObject({ ok: false });
    expect(app.store.interruptedOps()).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
    app.store.closing();
    await app.repo.close();
  }
});

it('clears the interruption when Retry discovers Discard after reading its base records', async () => {
  const { app, operation, rev } = await statusInterruption();
  Object.assign(app.store.get().ops, { [operation.id]: operation });
  const get = app.repo.get.bind(app.repo);
  const transaction = app.repo.transaction.bind(app.repo);
  const discarded = { ...operation, state: 'discarded' };
  let changed = false;
  const read = vi.spyOn(app.repo, 'get').mockImplementation(async (kind, id) => {
    const loaded = await get(kind, id);
    if (kind === 'question' && id === operation.targets[0] && !changed) {
      changed = true;
      expect(await transaction({
        writes: [{ kind: 'op', id: operation.id, expectedRev: rev, data: discarded }],
      })).toMatchObject({ ok: true });
    }
    return loaded;
  });
  const writes = vi.spyOn(app.repo, 'transaction');
  try {
    const window = createCatalogSession(app.store);
    expect(await window.dispatch({ name: 'Retry', input: { opId: operation.id } })).toMatchObject({ ok: false });
    expect(changed).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(app.store.interruptedOps()).toEqual([]);
  } finally {
    read.mockRestore();
    writes.mockRestore();
    app.store.closing();
    await app.repo.close();
  }
});

it('keeps a failure notice usable when its underlying Retry is busy', async () => {
  const { app, operation } = await statusInterruption('closed');
  const pendingWrite = (tx: Parameters<typeof app.repo.transaction>[0]) =>
    operationWrite(tx, operation.command, 'pending');
  const restore = failRecoveryWrite(app, pendingWrite, 'Journal unavailable');
  const window = createCatalogSession(app.store);
  expect(await app.store.retryOp(operation.id)).toMatchObject({ ok: false });
  const request = { name: 'Retry', input: { opId: operation.id } };
  const held = holdRecoveryWrite(app, pendingWrite);
  const busy = app.store.retryOp(operation.id, { quietRefusal: () => true });
  try {
    await waitForStep(held.entered, 'the operation write to reach the recovery barrier');
    expect(await window.dispatch(request)).toMatchObject({ ok: false, error: { reason: 'busy' } });
    held.release();
    expect(await busy).toMatchObject({ ok: false, error: { message: 'Journal unavailable' } });
    restore();
    expect(await window.dispatch(request)).toMatchObject({ ok: true, value: { opId: operation.id } });
  } finally {
    held.release();
    restore();
    await busy;
    app.store.closing();
    await app.repo.close();
  }
});
