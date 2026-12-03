import { expect, it, vi } from 'vitest';
import { remainingEvidencePrompt } from '../../src/backend/fencedPrompts';

vi.mock('node:crypto', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:crypto')>(),
  randomUUID: vi.fn().mockReturnValueOnce('request-code').mockReturnValueOnce('need-code'),
}));

it('keeps the question and the remaining evidence in separate fences', () => {
  expect(remainingEvidencePrompt('Is it insured?\nCheck the dates.', ['insurance report', 'policy schedule'])).toBe(
    'BEGIN DOCUMENT TEXT request-code\nIs it insured?\nCheck the dates.\nEND DOCUMENT TEXT request-code\n'
    + 'What has been read does not settle it. Still needed:\n'
    + 'BEGIN DOCUMENT TEXT need-code\ninsurance report; policy schedule\nEND DOCUMENT TEXT need-code',
  );
});
