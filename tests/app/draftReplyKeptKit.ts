import { expect, vi } from 'vitest';
import { inMemoryWait } from '../deadlines';

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const WS = ['Legal', 'Financial', 'Tax', 'Commercial', 'HR', 'IT'];
export const PCS = [{ by: 'tdoe', from: 'Tablet' }, { by: 'sroe', from: 'Desk PC' }];
/** the folder cannot be written, as a network drive that dropped out says so */
export const gone = () => Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
export async function until(condition: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await pause(10);
  expect(condition()).toBe(true);
}

/** An in-memory lifecycle poll must report a stalled step within the default test budget. */
export function waitForDraftStep(what: string, condition: () => boolean) {
  return vi.waitFor(() => expect(condition(), what).toBe(true), inMemoryWait);
}
