import { afterAll, describe, expect, it } from 'vitest';
import { RequestDraft } from '../../src/app/commands/drafts';
import type { Store } from '../../src/app/store';
import { steppedRun } from '../fixtures/steppedRun';

const draftsPerStep = 100;

function gateDraftRequests(store: Store, pause: () => Promise<void>) {
  const original = store.dispatch;
  const dispatch = original.bind(store);
  let requested = 0;
  let ready = Promise.resolve();
  store.dispatch = async (command, input, options, beforePlanning) => {
    if (command.name === RequestDraft.name) {
      if (requested++ % draftsPerStep === 0) ready = pause();
      await ready;
    }
    return dispatch(command, input, options, beforePlanning);
  };
  return { count: () => requested, restore: () => { store.dispatch = original; } };
}

/** Advance one real Draft All by groups of request dispatches without changing the size of its worklist. */
export function draftBatch(
  name: string, requested: number, scenario: (gate: (store: Store) => void) => Promise<void>,
) {
  describe(name, { concurrent: false, shuffle: false }, () => {
    let workflow: ReturnType<typeof steppedRun<void>>;
    afterAll(() => workflow?.close());

    it('prepares the deal and reaches the first request', async () => {
      workflow = steppedRun(async (pause) => {
        await pause();
        let gate: ReturnType<typeof gateDraftRequests> | undefined;
        try {
          await scenario((store) => { gate = gateDraftRequests(store, pause); });
          expect(gate?.count()).toBe(requested);
        } finally {
          gate?.restore();
        }
      });
      await workflow.advance(false);
    });

    for (let start = 0; start < requested; start += draftsPerStep) {
      const end = Math.min(requested, start + draftsPerStep);
      it(`runs requests ${start + 1} through ${end}`, async () => {
        await workflow.advance(end === requested);
      });
    }
  });
}
