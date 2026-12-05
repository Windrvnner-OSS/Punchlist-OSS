// @vitest-environment node
import { expect, test } from 'vitest';
import { StandInService } from '../../src/backend/service';
import { tokenHolder } from '../../src/backend/signInToken';
import { hostService } from '../../src/host/hostModel';

test('a build that is not the shipped program keeps the stand-in model', () => {
  expect(hostService(tokenHolder({ waitMs: 0 }))).toBeInstanceOf(StandInService);
  expect(hostService(tokenHolder({ waitMs: 0 }), undefined, false)).toBeInstanceOf(StandInService);
});

test('the shipped program uses the configured model service, never the stand-in', () => {
  const service = hostService(tokenHolder({ waitMs: 0 }), undefined, true);
  expect(service).not.toBeInstanceOf(StandInService);
  expect(typeof service.complete).toBe('function');
});
