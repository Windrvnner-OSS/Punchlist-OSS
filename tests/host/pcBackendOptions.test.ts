// @vitest-environment node
import os from 'node:os';
import { expect, test } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { pcBackendOptions } from '../../src/desktop/pcBackendOptions';
import { hostBackendOptions } from '../../src/host/hostBackendOptions';

const places = { localPath: '/local', workPath: '/work' };
const folders = { modelPath: '/models' };
const never = (() => { throw new Error('the worker must not start in this test'); }) as never;
const on = { meaningSearch: true, meaningModel: 'medium' } as const;
const off = { meaningSearch: false, meaningModel: 'medium' } as const;

test('the PC options name the real PC and person, the machine, the sync check and the meaning engine', () => {
  const options = pcBackendOptions('/shared', places, { meaning: folders, search: on, spawn: never });
  expect(options.label).toBe(os.hostname());
  expect(options.user()).toBe(os.userInfo().username);
  expect(typeof options.inTouch).toBe('function');
  expect(options).toHaveProperty('machine');
  expect(options.meaning).toBeDefined();
});

test('meaning search off in the control file leaves the engine out', () => {
  expect(pcBackendOptions('/shared', places, { meaning: folders, search: off }).meaning).toBeUndefined();
});

test('the CLI host passes the backend every key the desktop passes about the PC', () => {
  const desktop = pcBackendOptions('/shared', places, { meaning: folders, search: on, spawn: never });
  const host = hostBackendOptions({
    sharedPath: '/shared', person: null, places, holder: tokenHolder({ waitMs: 0 }),
    meaning: folders, search: on, spawn: never,
  });
  for (const key of Object.keys(desktop)) expect(host, key).toHaveProperty(key);
  expect(host.label).not.toBe('Test host');
  expect(host.user()).not.toBe('Test user');
  expect(host.meaning).toBeDefined();
});
