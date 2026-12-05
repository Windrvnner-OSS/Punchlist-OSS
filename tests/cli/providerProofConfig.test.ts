import { expect, test } from 'vitest';
// @ts-expect-error the loader is plain JavaScript run by the built program's host
import { initialize, load } from './providerProofConfig.mjs';

const bundleUrl = 'file:///bundle/assets/control.js';
const reply = (source: string) => async () => ({ source: Buffer.from(source), format: 'module' });

test('a changed settings line is refused instead of left on the real settings', async () => {
  initialize({ bundle: 'file:///bundle', control: { models: { service: 'north' } } });
  await expect(load(bundleUrl, {}, reply('let control = valuesOf(SPEC);'))).rejects.toThrow('settings line');
});

test('the settings line is replaced with the test settings', async () => {
  initialize({ bundle: 'file:///bundle', control: { models: { service: 'north' } } });
  const result = await load(bundleUrl, {}, reply('var control = valuesOf(SPEC);'));
  expect(Buffer.from(result.source).toString()).toContain('"service":"north"');
});

test('an asset that has no settings is passed through unchanged', async () => {
  initialize({ bundle: 'file:///bundle', control: {} });
  const result = await load(bundleUrl, {}, reply('export const nothing = 1;'));
  expect(Buffer.from(result.source).toString()).toBe('export const nothing = 1;');
});
