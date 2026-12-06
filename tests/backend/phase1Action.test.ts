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

it('preserves valid Q&A marks when stored preferences contain invalid values', () => {
  expect(prefsFrom({
    model: 19, qaSeen: { q_first: '2026-11-15T10:00:00.000Z', q_other: false },
  })).toEqual({
    model: null, qaSeen: { q_first: '2026-11-15T10:00:00.000Z' },
  });
});

it('preserves the valid stored values when a preference is changed', () => {
  const stored = { model: 19, qaSeen: { q_first: '2026-11-15T10:00:00.000Z', q_other: false } };
  expect(updatedPrefs(stored, { model: 'careful' })).toEqual({
    model: 'careful', qaSeen: { q_first: '2026-11-15T10:00:00.000Z' },
  });
});

it('falls back for a malformed Q&A mark map while keeping the model choice', () => {
  expect(prefsFrom({ model: 'fast', qaSeen: ['2026-11-15T10:00:00.000Z'] }))
    .toEqual({ model: 'fast', qaSeen: {} });
});
