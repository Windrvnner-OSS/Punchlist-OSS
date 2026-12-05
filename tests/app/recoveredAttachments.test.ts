import { expect, test, vi } from 'vitest';
import { DeleteDeal } from '../../src/app/commands/deals';
import { EditQuestionField } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { startUnattended } from '../../src/app/unattended';
import { ok, resultValue } from '../../src/domain/result';
import { syncAll, twoPcs } from './pcs';

test('the host carries a published file to a recovered deal before sending it with a message', async () => {
  const { A, B, dealId, qid } = await twoPcs();
  const store = B.store;
  const file = { doc: 'Facility agreement.pdf', docId: 'facility-agreement' };
  const available = new Set<string>();
  store.services.docs.attach = async (owner) => {
    available.add(owner);
    return ok(file);
  };
  store.services.docs.unsendable = async (owner, ids) => ok(available.has(owner) ? [] : ids);
  const carry = vi.fn(async (original: string, copy: string) => {
    if (available.has(original)) available.add(copy);
    return ok({ written: 1, unresolved: 0 });
  });
  store.services.docs.carryAttached = carry;
  const stop = startUnattended(store);
  const session = createCatalogSession(store, { kind: 'outside' });
  try {
    const attached = await session.dispatch({ name: 'AttachChatFile', input: { dealId }, fileGrant: 'file' },
      () => ok({ name: file.doc, arrayBuffer: async () => Uint8Array.of(1).buffer }));
    expect(attached).toEqual(ok({ kind: 'action', data: file }));

    resultValue(await store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value: 'Offline' }));
    resultValue(await A.store.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware' }));
    await syncAll(A, B);
    const recovered = () => Object.values(store.get().deals).find(({ name }) => name.endsWith('(recovered)'));
    await expect.poll(recovered).toBeDefined();
    const copy = recovered()!.id;
    expect(await session.dispatch({
      name: 'Chat', input: { dealId: copy, message: 'Read the signed agreement.', attachments: [file] },
    })).toMatchObject({ ok: true, value: { data: { state: 'done' } } });
    expect(carry).toHaveBeenCalledWith(dealId, copy);
  } finally {
    session.dispose();
    stop();
    await Promise.all([A.store.quiesce(), store.quiesce()]);
    await Promise.all([A.repo.close(), B.repo.close()]);
  }
});
