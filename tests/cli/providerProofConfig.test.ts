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
