/** What `settledWithin` returns when the time ran out first. */
export const LATE = Symbol('late');

/** The promise's value, or `LATE` when it has not settled within `ms`. The promise itself is left to settle on its own. */
export async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}
