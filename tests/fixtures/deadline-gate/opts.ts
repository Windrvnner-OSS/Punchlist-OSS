import { test } from 'vitest';

export const importedOpts = { timeout: 21_000 };
export function helperReg(name: string) {
  test(name, () => {}, 22_000);
}
