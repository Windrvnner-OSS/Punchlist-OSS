// @vitest-environment node
import { expect, test } from 'vitest';
import { StandInService, type TokenUse } from '../../src/backend/service';
import { tokenHolder } from '../../src/backend/signInToken';
import { hostKeyProbe, hostModel, hostService } from '../../src/host/hostModel';

test('a build that is not the shipped program keeps the stand-in model', () => {
  expect(hostService(tokenHolder({ waitMs: 0 }))).toBeInstanceOf(StandInService);
  expect(hostService(tokenHolder({ waitMs: 0 }), undefined, false)).toBeInstanceOf(StandInService);
});

test('the host stand-in reports token usage and the joined prompt length after sign-in', async () => {
  const service = hostModel(tokenHolder({ token: 'test-key' }));
  service.usageOf = () => ({ input: 11, output: 3, cacheRead: 2 });
  const usage: TokenUse[] = [];
  const chars: number[] = [];
  const input = { model: 'fast', shared: 'LIST', prompt: 'ASK' };
  await service.complete(input, (use) => usage.push(use), (count) => chars.push(count));
  expect(usage).toEqual([{ input: 11, output: 3, cacheRead: 2 }]);
  expect(chars).toEqual([9]);
});

test('the host stand-in reports token usage on a conversation turn after sign-in', async () => {
  const service = hostModel(tokenHolder({ token: 'test-key' }));
  service.usageOf = () => ({ input: 13, output: 5, cacheWrite: 2 });
  const usage: TokenUse[] = [];
  await service.converse({ model: 'fast', prompt: 'ASK' }, (use) => usage.push(use));
  expect(usage).toEqual([{ input: 13, output: 5, cacheWrite: 2 }]);
});

test('the shipped program uses the configured model service, never the stand-in', () => {
  const service = hostService(tokenHolder({ waitMs: 0 }), undefined, true);
  expect(service).not.toBeInstanceOf(StandInService);
  expect(typeof service.complete).toBe('function');
});

test('the key check takes any key outside the shipped program, and the service check inside it', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  holder.set('any-key');
  await expect(hostKeyProbe(holder, false).checkSignIn?.()).resolves.toBeUndefined();
  const real = hostKeyProbe(holder, true);
  expect(real).not.toBe(hostKeyProbe(holder, false));
  expect(typeof real.checkSignIn).toBe('function');
});
