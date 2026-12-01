import type { Research } from '../ports';
import type { Result } from '../domain/result';
import { settled } from './settled';

/** how often the window asks the backend for the steps of an answer it is working on */
const FOLLOW_MS = 700;

/**
 * Ask for the steps of an answer being worked on until `active` says it is done, handing each to `show`. A poll that
 * rejects is a poll that found nothing: the next one asks again (#1632).
 */
export async function followResearch(
  poll: (runId: string) => Promise<Result<Research | null>>,
  runId: string,
  active: () => boolean,
  show: (research: Research) => void,
) {
  while (active()) {
    await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS));
    if (!active()) break;
    const polled = await settled(() => poll(runId));
    if (active() && polled.ok && polled.value) show(polled.value);
  }
}
