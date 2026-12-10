import { noteSecondary } from '../ports/secondaryErrors';

/**
 * `most` workers (or fewer, when there are fewer `parts`) each run `work` until it has nothing left to take.
 * Every started worker is awaited; the first rejection in completion order is thrown and every other one is noted
 * with its full text, so no failure of a started worker goes unseen (#2039).
 */
export async function inWorkers(most: number, parts: number, work: () => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  const workers = Array.from({ length: Math.min(most, parts) }, async () => {
    try {
      await work();
    } catch (error) {
      failures.push(error);
      throw error;
    }
  });
  await Promise.allSettled(workers);
  if (failures.length) {
    const [primary, ...secondary] = failures;
    noteSecondary(secondary, 'finishing parallel model workers');
    throw primary;
  }
}
