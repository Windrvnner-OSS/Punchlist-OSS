import PQueue from 'p-queue';
import { control } from '../control';
import { noteSecondary } from '../ports/secondaryErrors';
import { currentStopSignal } from './signInToken';

/** Pull inner parts with only one queued part per slot. A stop or failure ends the pull, then started work drains. */
export async function pullParts<P>(
  parts: readonly P[], work: (part: P, index: number) => Promise<void>,
  keepGoing = () => true,
): Promise<number> {
  const limit = control.limits.modelAtOnce;
  const queue = new PQueue({ concurrency: limit });
  const stop = currentStopSignal();
  const failures: unknown[] = [];
  let started = 0;
  const canStart = () => !stop?.aborted && !failures.length && keepGoing();
  for (const [index, part] of parts.entries()) {
    if (!canStart()) break;
    void queue.add(async () => {
      if (!canStart()) return;
      started++;
      try {
        await work(part, index);
      } catch (error) {
        failures.push(error);
      }
    });
    if (queue.size >= limit) await queue.onSizeLessThan(limit);
  }
  await queue.onIdle();
  if (failures.length) {
    const [primary, ...secondary] = failures;
    noteSecondary(secondary, 'finishing parallel model parts');
    throw primary;
  }
  return started;
}
