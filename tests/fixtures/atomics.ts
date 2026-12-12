type WaitResult = 'ok' | 'not-equal' | 'timed-out';
type Wait = (array: Int32Array, index: number, value: number, timeout?: number) =>
  { async: false; value: WaitResult } | { async: true; value: Promise<WaitResult> };

/** Node 22 supports this call, but the selected TypeScript library does not declare it. */
export async function waitForAtomics(array: Int32Array, index: number, value: number, timeout?: number) {
  const { waitAsync } = Atomics as unknown as { waitAsync: Wait };
  return waitAsync.call(Atomics, array, index, value, timeout).value;
}
