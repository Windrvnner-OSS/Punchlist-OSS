import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/app/action';
import { prefsFrom, updatedPrefs } from '../../src/app/localSettings';
import type { Store } from '../../src/app/store';

it('validates the input and turns a rejected action into a failed result', async () => {
  const run = vi.fn(async () => { throw new Error('Service refused the request'); });
  const action = defineAction({
    name: 'Test',
    description: 'Test validation',
    confirms: false,
    input: z.object({ dealId: z.string() }),
    run,
  });
  const store = {} as Store;
  await expect(action.run(store, {} as { dealId: string })).resolves.toMatchObject({
    ok: false, error: { kind: 'invalid' },
  });
  expect(run).not.toHaveBeenCalled();
  await expect(action.run(store, { dealId: 'deal' })).resolves.toMatchObject({
    ok: false, error: { kind: 'failed', message: 'Service refused the request' },
  });
});

it('preserves valid preferences when stored preferences contain invalid values', () => {
  expect(prefsFrom({
    theme: 'light', model: 19, hideCols: { priority: true, response: 42 },
    qaOpen: { deal: 'question', other: false },
  })).toMatchObject({
    theme: 'light', hideCols: { priority: true }, qaOpen: { deal: 'question' },
  });
});

it('preserves the valid stored values when a preference is changed', () => {
  const stored = {
    theme: 'light', hideCols: { priority: true, response: 42 }, qaOpen: { deal: 'question' }, model: 19,
  };
  expect(updatedPrefs(stored, { landing: 'qa' })).toMatchObject({
    theme: 'light', hideCols: { priority: true }, qaOpen: { deal: 'question' }, landing: 'qa',
  });
});

it('falls back for a malformed theme and keeps the other valid choices', () => {
  expect(prefsFrom({ theme: 'sepia', hideCols: { priority: true }, qaOpen: { deal: 'question' } })).toMatchObject({
    theme: 'system', hideCols: { priority: true }, qaOpen: { deal: 'question' },
  });
});
