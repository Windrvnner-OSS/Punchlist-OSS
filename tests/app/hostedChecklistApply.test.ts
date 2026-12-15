// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';
import { failRecoveryWrite, holdRecoveryWrite, operationWrite } from './recoveryKit';

type Preview = { preview: string };
type Applied = { undo: { handle: string } };

it('accepts the handle only once, even when a second apply arrives concurrently', async () => {
  const app = await checklistHost();
  const { preview } = actionData<Preview>(await app.preview());
  const [first, second] = await Promise.all([app.apply(preview), app.apply(preview)]);
  expectOk(first);
  expect(second).toMatchObject({ ok: false, error: { code: 'notFound' } });
  const before = app.snapshot();
  expect(await app.apply(preview)).toMatchObject({ ok: false, error: { code: 'notFound' } });
  expect(app.snapshot()).toEqual(before);
});

it('refuses unknown handles and handles presented by a different or disposed peer without writing', async () => {
  const app = await checklistHost();
  const { preview } = actionData<Preview>(await app.preview());
  const other = createCatalogSession(app.store);
  const before = app.snapshot();
  expect(await app.apply('unknown')).toMatchObject({ ok: false, error: { code: 'notFound' } });
  expect(await other.dispatch({ name: 'ApplyChecklistImport', input: { previewHandle: preview } }))
    .toMatchObject({ ok: false, error: { code: 'notFound' } });
  app.peer.dispose();
  expect(await app.apply(preview)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(app.snapshot()).toEqual(before);
});

it('refuses a held apply whose peer closes while the list write is queued', async () => {
  const app = await checklistHost();
  const { preview } = actionData<Preview>(await app.preview());
  const blocked = holdRecoveryWrite(app, (transaction) => operationWrite(transaction, 'BringInList', 'pending'));
  const intervening = app.changeList();
  await blocked.entered;
  const apply = app.apply(preview);
  app.peer.dispose();
  blocked.release();
  const { opId } = resultValue(await intervening);
  expect(await apply).toMatchObject({ ok: false, error: { code: 'notFound' } });
  expect(Object.keys(app.store.get().ops)).toEqual([opId]);
  expect(app.store.get().firmList[generalId].items).toEqual([{ text: 'An intervening list' }]);
});

it('refuses a held apply whose connection closes while the list write is queued on a shared session', async () => {
  const app = await checklistHost();
  const { preview } = actionData<Preview>(await app.preview());
  const blocked = holdRecoveryWrite(app, (transaction) => operationWrite(transaction, 'BringInList', 'pending'));
  const intervening = app.changeList();
  await blocked.entered;
  const connection = new AbortController();
  const request = { name: 'ApplyChecklistImport', input: { previewHandle: preview } };
  const apply = app.peer.dispatch(request, undefined, connection.signal);
  connection.abort();
  blocked.release();
  const { opId } = resultValue(await intervening);
  expect(await apply).toMatchObject({ ok: false, error: { code: 'notFound' } });
  expect(Object.keys(app.store.get().ops)).toEqual([opId]);
  expect(app.store.get().firmList[generalId].items).toEqual([{ text: 'An intervening list' }]);
});

it.each([{ remove: [-1] }, { remove: [3] }, { useReword: [3] }, { useReword: [0] }])(
  'refuses a choice not offered in the preview and names the range for %o', async (choices) => {
    const app = await checklistHost();
    const { preview } = actionData<Preview>(await app.preview());
    const before = app.snapshot();
    expect(await app.apply(preview, choices)).toMatchObject({ ok: false, error: {
      code: 'rejected', message: expect.stringMatching(/0 to 2.*--remove\b.*--use-reword\b/), fix: expect.any(String),
    } });
    expect(app.snapshot()).toEqual(before);
  },
);

it('applies the same preview after correcting a mistyped position, then consumes the handle', async () => {
  const app = await checklistHost(1);
  const { preview } = actionData<Preview>(await app.preview());
  const before = app.snapshot();
  expect(await app.apply(preview, { useReword: [0] })).toMatchObject({ ok: false, error: { code: 'rejected' } });
  expect(app.snapshot()).toEqual(before);
  expect(await app.apply(preview, { useReword: [1] })).toMatchObject({
    ok: true, value: { kind: 'action', data: { items: 3, deals: 1, missed: [] } },
  });
  expect(app.store.get().firmList[generalId].items[1].text).toBe('Reworded second request');
  const after = app.snapshot();
  expect(await app.apply(preview)).toMatchObject({ ok: false, error: { code: 'notFound' } });
  expect(app.snapshot()).toEqual(after);
});

it('refuses a changed destination without writing the list or deal items', async () => {
  const app = await checklistHost(1);
  const { preview } = actionData<Preview>(await app.preview());
  resultValue(await app.changeList());
  const before = app.snapshot();
  const stale = { ok: false, error: {
    code: 'rejected', message: 'The list changed since the preview: run the preview again',
  } };
  expect(await app.apply(preview)).toMatchObject(stale);
  expect(app.snapshot()).toEqual(before);
  expect(await app.apply(preview)).toMatchObject(stale);
  expect(app.snapshot()).toEqual(before);
});

it('refuses a list edit from another PC before making a journal entry', async () => {
  const app = await checklistHost(1);
  resultValue(await app.changeList());
  const { preview } = actionData<Preview>(await app.preview());
  app.changeListElsewhere();
  const { shared, local } = app.snapshot();
  expect(await app.apply(preview)).toMatchObject({ ok: false, error: {
    code: 'rejected', message: 'The list changed since the preview: run the preview again',
  } });
  expect(app.saved.shared.files).toEqual(shared);
  expect(app.saved.local.files).toEqual(local);
  expect(app.store.get().items).toEqual({});
});

it('reports the missed deal and counts only records that were written', async () => {
  const app = await checklistHost(2);
  const [first, second] = Object.values(app.store.get().deals);
  const restore = failRecoveryWrite(app, (transaction) => transaction.writes.some((write) =>
    write.kind === 'item' && (write.data as { dealId: string }).dealId === second.id), 'Deal is read-only');
  const { preview } = actionData<Preview>(await app.preview());
  const result = actionData<Applied>(await app.apply(preview));
  restore();
  expect(result).toMatchObject({ items: 3, deals: 1, missed: [{ deal: second.name, why: 'Deal is read-only' }], undo: {
    command: 'undo imports --checklist', target: generalId, count: 4,
  } });
  expect(result.undo.handle.split(',')).toHaveLength(2);
  expect(Object.values(app.store.get().items).map((item) => item.dealId)).toEqual(Array(3).fill(first.id));
});

it.each(['omit', 'decline', 'take', 'remove'] as const)('imports a proposed split with the %s choice', async (choice) => {
  const parts = ['The report is complete.', 'The report is signed.'];
  const original = 'The report is complete and signed.';
  const app = await checklistHost(0, [original, 'Keep this item']);
  app.store.services.ai.reword = async () => ({ ok: true, value: [{ at: 0, parts }] });
  const preview = actionData<Preview>(await app.preview());
  expect(preview).toMatchObject({ rewords: { items: [{ at: 0, parts }] }, useReword: { items: [] } });
  const choices = { omit: {}, decline: { useReword: [] }, take: { useReword: [0] }, remove: { remove: [0] } };
  expectOk(await app.apply(preview.preview, choices[choice]));
  const first = { omit: [original], decline: [original], take: parts, remove: [] }[choice];
  expect(app.store.get().firmList[generalId].items.map(({ text }) => text)).toEqual([...first, 'Keep this item']);
});
