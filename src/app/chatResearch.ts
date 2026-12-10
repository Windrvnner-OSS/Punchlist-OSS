import type { Research } from '../ports';
import type { Result } from '../domain/result';
import type { Store } from './store';
import { settled } from './settled';

/** How often the Store asks the backend for the steps of an answer it is working on */
const FOLLOW_MS = 700;

/**
 * Ask for the steps of an answer being worked on until `active` says it is done, handing each to `show`. A poll that
 * rejects is a poll that found nothing: the next one asks again (#1632).
 */
export async function followResearch(
  store: Store,
  poll: (runId: string) => Promise<Result<Research | null>>,
  runId: string,
  active: () => boolean,
  show: (research: Research) => void,
) {
  while (!store.quiescing && active()) {
    await store.wait(FOLLOW_MS);
    if (store.quiescing || !active()) break;
    const polled = await settled(() => poll(runId));
    if (active() && polled.ok && polled.value) show(polled.value);
  }
}

export function setResearchSteps(store: Store, messageId: string, research: Research | null) {
  store.activity(({ researching }) => {
    const { [messageId]: _was, ...rest } = researching;
    return { researching: research ? { ...rest, [messageId]: research } : rest };
  });
}

/** The person stops an answer being worked on and gets back what was found so far. */
export async function stopAnswer(store: Store, messageId: string, current = () => true) {
  const ai = store.services.ai;
  if (!ai.stop) return;
  const result = await settled(() => ai.stop!(messageId));
  // biome-ignore lint/plugin: render-error allowance, area PR 8
  if (!result.ok && current()) store.toast(result.error.message, 'warn');
  return result;
}
