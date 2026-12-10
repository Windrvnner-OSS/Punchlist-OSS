import { vi } from 'vitest';
import { ok } from '../../src/domain/result';
import type { SpreadsheetCodec } from '../../src/ports';
import { emptyDeal, make } from './dealKit';

export async function setupMemo() {
  const docx = new Uint8Array([1]);
  const pdf = new Uint8Array([2]);
  const checkPath = vi.fn(async (_path: string) => ok(undefined));
  const writePath = vi.fn(async (path: string, _bytes: Uint8Array) => ok({ path }));
  const document = vi.fn(async (_input: Parameters<NonNullable<SpreadsheetCodec['document']>>[0]) => ok({ docx, pdf }));
  const made = make({ fs: { checkPath, writePath }, document });
  const { store } = made;
  const dealId = await emptyDeal(made);
  const summary = { summary: ['The project has one key risk.'], ratings: {} };
  const memo = vi.fn(async () => ok(summary));
  store.services.ai.memo = memo;
  return { store, dealId, docx, pdf, checkPath, writePath, document, memo, summary };
}
