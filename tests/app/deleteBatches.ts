import { afterAll, it } from 'vitest';
import { steppedRun } from '../fixtures/steppedRun';

const crossingsPerBatch = 30;

export async function eachCrossing<T>(
  rows: readonly T[], pause: () => Promise<void>, work: (row: T, index: number) => Promise<void>,
) {
  for (const [index, row] of rows.entries()) {
    if (index % crossingsPerBatch === 0) await pause();
    await work(row, index);
  }
}

/** Report the ranges that complete while still running the same operations and checking the full result. */
export function deleteBatches(
  label: string, groupSizes: readonly number[], run: (pause: () => Promise<void>) => Promise<void>,
) {
  const batches = groupSizes.reduce((sum, count) => sum + Math.ceil(count / crossingsPerBatch), 0);
  let workflow: ReturnType<typeof steppedRun<void>>;
  afterAll(() => workflow?.close());
  for (let index = 0; index < batches; index++) {
    const number = index + 1;
    const testName = `${label} (${number}/${batches})`;
    it(testName, async () => {
      workflow ??= steppedRun(run);
      await workflow.advance(number === batches);
    });
  }
}
