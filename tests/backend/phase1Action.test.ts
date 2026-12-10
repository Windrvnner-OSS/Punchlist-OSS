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

it('keeps unrelated stored values, including an unreadable one, when the model changes', () => {
  const stored = { model: 'fast', qaSeen: { q_first: '2026-11-15T10:00:00.000Z', q_other: false }, other: 'kept' };
  expect(updatedPrefs(stored, { model: 'careful' })).toEqual({ ...stored, model: 'careful' });
});

it('falls back for a malformed Q&A mark map while keeping the model choice', () => {
  expect(prefsFrom({ model: 'fast', qaSeen: ['2026-11-15T10:00:00.000Z'] }))
    .toEqual({ model: 'fast', qaSeen: {} });
});

it('keeps unreadable marks for other questions when saving a seen mark', () => {
  const stored = { model: 'careful', qaSeen: { q_stale: 'old', q_other: false } };
  expect(updatedPrefs(stored, () => ({ qaSeen: { q_current: 'current' } }))).toEqual({
    model: 'careful', qaSeen: { q_other: false, q_current: 'current' },
  });
});

it('refuses to overwrite a stored mark map it cannot read', () => {
  const stored = { model: 'careful', qaSeen: ['saved work'] };
  expect(() => updatedPrefs(stored, { qaSeen: { q_current: 'current' } }))
    .toThrow('The stored Q&A marks are not a map');
  expect(updatedPrefs(stored, { model: 'fast' })).toEqual({ ...stored, model: 'fast' });
});

it('refuses to overwrite a stored preference record it cannot read', () => {
  expect(() => updatedPrefs(['saved work'], { model: 'fast' })).toThrow('The stored preferences are not a record');
});

it('refuses to overwrite an unreadable mark for the question being changed', () => {
  const stored = { qaSeen: { q_current: { saved: 'work' } } };
  expect(() => updatedPrefs(stored, { qaSeen: { q_current: 'current' } })).toThrow('The stored mark for q_current');
});

it('refuses to overwrite an unreadable stored model choice', () => {
  const stored = { model: { saved: 'work' } };
  expect(() => updatedPrefs(stored, { model: 'fast' })).toThrow('The stored model choice is unreadable');
});
