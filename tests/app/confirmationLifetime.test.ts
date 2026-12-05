// @vitest-environment node
import { expect, test } from 'vitest';
import { confirmationRegistry } from '../../src/app/actionConfirmation';
import { ok, resultValue } from '../../src/domain/result';

const lifetimeMs = 1_000;

function setup() {
  const clock = { now: 0 };
  const registry = confirmationRegistry(undefined, () => true, { lifetimeMs, now: () => clock.now });
  const publish = () => resultValue(registry.publish('approve', [], async () => ok({ kind: 'canceled' as const })));
  return { clock, registry, publish };
}

test('a receipt can be approved until its lifetime has passed', async () => {
  const { clock, registry, publish } = setup();
  const { receipt } = publish();
  clock.now = lifetimeMs - 1;
  expect(registry.hasReceipt(receipt)).toBe(true);
  expect(await registry.confirm(receipt, { kind: 'approve' })).toMatchObject({ ok: true });
});

test('a receipt past its lifetime is gone and says so', async () => {
  const { clock, registry, publish } = setup();
  const { receipt } = publish();
  clock.now = lifetimeMs + 1;
  expect(registry.hasReceipt(receipt)).toBe(false);
  expect(await registry.confirm(receipt, { kind: 'approve' })).toMatchObject({
    ok: false, error: { kind: 'notFound', message: 'Confirmation is no longer available' },
  });
});

test('expired receipts are dropped when a new one is published, so the registry does not grow', () => {
  const { clock, registry, publish } = setup();
  const old = publish();
  clock.now = lifetimeMs + 1;
  publish();
  expect(registry.hasReceipt(old.receipt)).toBe(false);
  expect(registry.size()).toBe(1);
});

test('with no lifetime a receipt stays until its connection ends, as before', () => {
  const registry = confirmationRegistry();
  const { receipt } = resultValue(registry.publish('approve', [], async () => ok({ kind: 'canceled' as const })));
  expect(registry.hasReceipt(receipt)).toBe(true);
});
