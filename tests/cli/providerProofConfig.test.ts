import { expect, test } from 'vitest';
// @ts-expect-error The provider fixture is a standalone Node loader.
import { initialize, load } from './providerProofConfig.mjs';

const bundle = 'file:///checkout/out/provider-proof';
const source = { format: 'module', source: 'var control = valuesOf(SPEC);' };

test.each(['host.mjs', 'assets/control.js'])('configures the provider in %s', async (file) => {
  initialize({ bundle, control: { models: { service: 'vertex' }, signIn: { apiKey: true } } });
  const configured = await load(`${bundle}/${file}`, {}, async () => source);
  expect(configured.source).toContain('"models": {...base["models"], ...{"service":"vertex"}}');
  expect(configured.source).toContain('"signIn": {...base["signIn"], ...{"apiKey":true}}');
});

test('does not rewrite a neighboring bundle with the same path prefix', async () => {
  initialize({ bundle, control: { models: { service: 'vertex' } } });
  const original = await load(`${bundle}-other/assets/control.js`, {}, async () => source);
  expect(original).toBe(source);
});

test('a changed settings line is refused instead of left on the real settings', async () => {
  initialize({ bundle, control: { models: { service: 'vertex' } } });
  const changed = async () => ({ format: 'module', source: 'let control = valuesOf(SPEC);' });
  await expect(load(`${bundle}/assets/control.js`, {}, changed)).rejects.toThrow('settings line');
});

test('a file that has no settings is passed through unchanged', async () => {
  initialize({ bundle, control: {} });
  const plain = { format: 'module', source: 'export const nothing = 1;' };
  expect(await load(`${bundle}/assets/other.js`, {}, async () => plain)).toBe(plain);
});

test('a file already given the test settings is passed through unchanged', async () => {
  initialize({ bundle, control: { models: { service: 'vertex' } } });
  const configured = await load(`${bundle}/host.mjs`, {}, async () => source);
  const again = await load(`${bundle}/host.mjs`, {}, async () => configured);
  expect(again).toBe(configured);
});
