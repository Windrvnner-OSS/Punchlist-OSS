// @vitest-environment node
import { expect, it } from 'vitest';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { CreateQuestion } from '../../src/app/commands/questions';
import { DRAFT_ENDED } from '../../src/app/draftEnded';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { nodeFolder } from '../../src/backend/nodeFolder';
import type { Question } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { fixture } from '../host/hostLifecycleHarness';
import { deferred } from '../fixtures/deferred';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it.each([
  { ownership: 'owns the endpoint', ownsInstall: true },
  { ownership: 'does not own the endpoint', ownsInstall: undefined },
])('an orphaned draft with a fresh heartbeat when the host $ownership', async ({ ownsInstall }) => {
  const setup = fixture();
  const { store, repo, saved } = recoveryApp();
  const local = hostPreferences(nodeFolder(setup.install.preferencesPath), () => undefined);
  store.services.local = local;
  const entered = deferred<void>();
  store.services.ai.draft = () => {
    entered.resolve();
    return new Promise(() => {});
  };
  let host: RunningHost | undefined;
  try {
    const dealId = await recoveryDeal({ store, repo, saved });
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What is the cap?' }));
    const questionId = Object.keys(store.get().questions)[0];
    void runDraftAll(store, dealId);
    await entered.promise;
    const question = () => (repo.peek('question', questionId)!.envelope.data as Question);
    const opId = question().draft?.opId;
    expect(question().draft).toMatchObject({ status: 'pending', opId: expect.any(String) });
    expect(resultValue(await repo.get('op', opId!))?.envelope.data).toMatchObject({
      command: 'RequestDraft', state: 'succeeded',
    });
    expect(local.read('alive')).not.toBeNull();
    store.dispose(); // Hard death does not drain the effect or remove the heartbeat.

    const { local: _local, ...services } = store.services;
    const answer = async () => ok({ status: 'found' as const, text: 'See Schedule 2.', sources: [] });
    host = resultValue(await startHost({
      ...setup,
      ownsInstall,
      storeServices: () => ({ ...services, ai: { ...services.ai, draft: answer } }),
    }));
    const restarted = host.active()!.store;
    await restarted.loadDeal(dealId, { gaps: false });
    if (!ownsInstall) {
      expect(question().draft).toMatchObject({ status: 'pending', opId });
      return;
    }
    expect(question().draft).toMatchObject({ status: 'failed', opId, error: DRAFT_ENDED });
    expect(resultValue(await runDraftAll(restarted, dealId))).toMatchObject([{ questionId, outcome: 'drafted' }]);
    expect(question().draft).toMatchObject({ status: 'found', text: 'See Schedule 2.' });
    expect(question().draft?.opId).not.toBe(opId);
  } finally {
    store.dispose();
    await host?.close();
    await repo.close();
    setup.clean();
  }
});
