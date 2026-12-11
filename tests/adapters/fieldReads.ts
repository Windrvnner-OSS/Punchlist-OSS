/** Observe field reads at scale without changing the inputs returned to the code under test. */
export function fieldReads<Item extends object>(items: readonly Item[], ...keys: Array<keyof Item>) {
  let reads = 0;
  for (const item of items) {
    for (const key of keys) {
      const value = item[key];
      Object.defineProperty(item, key, {
        get() {
          reads++;
          return value;
        },
      });
    }
  }
  return () => reads;
}
