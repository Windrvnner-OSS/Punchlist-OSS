// @vitest-environment node
import { expect, test } from 'vitest';
import { StandInService } from '../../src/backend/service';
import { tokenHolder } from '../../src/backend/signInToken';
import { hostKeyProbe, hostService } from '../../src/host/hostModel';

test('a build that is not the shipped program keeps the stand-in model', () => {
  expect(hostService(tokenHolder({ waitMs: 0 }))).toBeInstanceOf(StandInService);
  expect(hostService(tokenHolder({ waitMs: 0 }), undefined, false)).toBeInstanceOf(StandInService);
});

test('the host stand-in reports the joined prompt length after sign-in', async () => {
  const service = hostService(tokenHolder({ token: 'test-key' }), undefined, false);
  const recorded: number[] = [];
  await service.complete({ model: 'fast', shared: 'LIST', prompt: 'ASK' }, undefined, (chars) => recorded.push(chars));
  expect(recorded).toEqual([9]);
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
