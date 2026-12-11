import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { tmp } from '../backend/docsKit';
import { Store } from '../../src/app/store';
import { make } from '../app/dealKit';
import { expect, test, vi } from 'vitest';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { memFolder } from '../adapters/memFolder';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

test('operation heartbeats persist separately from host preferences', async () => {
  const files = memFolder();
  const preferences = hostPreferences(files, vi.fn());
  expect(await preferences.write('prefs', { model: 'fast' })).toMatchObject({ ok: true });
  const heartbeat = { active: '2026-12-01T00:00:00.000Z' };
  expect(await preferences.write('alive', heartbeat)).toMatchObject({ ok: true });
  expect(JSON.parse(files.read('preferences.json')!)).toEqual({ prefs: { model: 'fast' } });
  expect(JSON.parse(files.read('heartbeat.json')!)).toEqual({ alive: heartbeat });

  const reopened = hostPreferences(files, vi.fn());
  expect(reopened.read('alive')).toEqual(heartbeat);
  expect(await reopened.write('prefs', null)).toMatchObject({ ok: true });
  expect(reopened.read('prefs')).toBeNull();
  expect(reopened.read('alive')).toEqual(heartbeat);
});

test('an exclusive host ignores old heartbeats on reads and on its first update', () => {
  const files = memFolder();
  const heartbeat = JSON.stringify({ alive: { old: '2026-12-01T00:00:00.000Z' } });
  files.write('heartbeat.json', heartbeat);
  const preferences = hostPreferences(files, vi.fn(), true);
  expect(preferences.read('alive')).toBeNull();
  const read = vi.spyOn(files, 'readBytes').mockImplementationOnce(() => {
    throw new Error('Heartbeat read refused');
  });
  expect(preferences.update!('alive', () => ({}))).toMatchObject({ ok: false });
  read.mockRestore();
  expect(files.read('heartbeat.json')).toBe(heartbeat);

  const active = { active: '2026-12-01T00:00:01.000Z' };
  const stamp = vi.fn(() => active);
  expect(preferences.update!('alive', stamp)).toMatchObject({ ok: true });
  expect(stamp).toHaveBeenCalledExactlyOnceWith(null);
  expect(preferences.read('alive')).toEqual(active);
  expect(preferences.update!('alive', stamp)).toMatchObject({ ok: true });
  expect(stamp).toHaveBeenLastCalledWith(active);
});

test('a failed preference write preserves the committed value and does not notify observers', async () => {
  const files = memFolder();
  const preferences = hostPreferences(files, vi.fn());
  const observed = vi.fn();
  preferences.watch?.(observed);
  expect(await preferences.write('prefs', { model: 'fast' })).toMatchObject({ ok: true });
  const write = vi.spyOn(files, 'write').mockImplementationOnce(() => {
    throw Object.assign(new Error('preference volume refused the replacement blocks'), { code: 'ENOSPC' });
  });
  expect(await preferences.write('prefs', { model: 'thorough' })).toMatchObject({
    ok: false,
    error: {
      kind: 'storageFull',
      cause: 'The saved file could not be updated: preferences.json: preference volume refused the replacement blocks',
    },
  });
  expect(preferences.read('prefs')).toEqual({ model: 'fast' });
  expect(JSON.parse(files.read('preferences.json')!)).toEqual({ prefs: { model: 'fast' } });
  expect(observed).toHaveBeenCalledExactlyOnceWith('prefs');
  write.mockRestore();
});

test('damaged preferences are set aside before a subsequent write', async () => {
  const files = memFolder();
  const original = '{"prefs":';
  files.write('preferences.json', original);
  const warn = vi.fn();
  const preferences = hostPreferences(files, warn);
  expect(preferences.read('prefs')).toBeNull();
  const damaged = files.list().find((name) => name.startsWith('preferences.json.damaged-'));
  if (!damaged) throw new Error('Expected the unreadable file to be kept');
  expect(files.read(damaged)).toBe(original);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(damaged));
  expect(warn.mock.calls[0][0]).toContain('Unexpected end of JSON input');
  expect(await preferences.write('prefs', { model: 'fast' })).toMatchObject({ ok: true });
  expect(files.read(damaged)).toBe(original);
});

test('a refused read stops writes without replacing the unreadable file', async () => {
  const files = memFolder();
  const original = '{"prefs":{"model":"fast"}}';
  files.write('preferences.json', original);
  const read = vi.spyOn(files, 'readBytes').mockImplementationOnce(() => {
    throw new Error('File unavailable');
  });
  const preferences = hostPreferences(files, vi.fn());
  expect(await preferences.write('prefs', { model: 'thorough' })).toMatchObject({ ok: false });
  read.mockRestore();
  expect(files.read('preferences.json')).toBe(original);
});

test('Updating seen state keeps the saved model and opaque preferences', () => {
  const files = memFolder();
  const saved = {
    prefs: { model: { saved: 'fast' }, opaque: Array.from({ length: 500 }, (_, index) => index), qaSeen: {} },
  };
  files.write('preferences.json', JSON.stringify(saved));
  const local = hostPreferences(files, vi.fn());
  const { store } = make();
  const reopened = new Store({ ...store.services, local });
  expect(reopened.savePrefs({ qaSeen: { question: 'seen' } })).toMatchObject({ ok: true });
  expect(JSON.parse(files.read('preferences.json')!)).toEqual({
    prefs: { ...saved.prefs, qaSeen: { question: 'seen' } },
  });
});

test('A warm preference cache cannot overwrite a file it can no longer read', () => {
  const files = memFolder();
  const first = { prefs: { model: 'fast' } };
  files.write('preferences.json', JSON.stringify(first));
  const local = hostPreferences(files, vi.fn());
  expect(local.read('prefs')).toEqual(first.prefs);
  const original = JSON.stringify({
    prefs: { model: 'thorough', opaque: Array.from({ length: 500 }, (_, index) => index) },
  });
  files.write('preferences.json', original);
  const read = vi.spyOn(files, 'readBytes').mockImplementationOnce(() => {
    throw new Error('Preference read refused');
  });
  try {
    expect.soft(local.write('other', true)).toMatchObject({ ok: false });
  } finally {
    read.mockRestore();
  }
  expect.soft(files.read('preferences.json')).toBe(original);
  expect(local.write('other', true)).toMatchObject({ ok: true });
  expect(JSON.parse(files.read('preferences.json')!)).toEqual({ ...JSON.parse(original), other: true });
});

test.each(['prefs', 'attachment-carries'])('a refused %s update names its saved file', (key) => {
  const root = tmp();
  const files = nodeFolder(root);
  const original = '{"prefs":{},"attachment-carries":[]}';
  files.write('preferences.json', original);
  const preferences = hostPreferences(files, vi.fn());
  const result = preferences.update!(key, () => {
    throw new Error('Saved entry cannot be edited');
  });
  expect(result).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining(path.join(root, 'preferences.json')) },
  });
  expect(JSON.stringify(result)).toContain('Saved entry cannot be edited');
  expect(files.read('preferences.json')).toBe(original);
});

test('a seen-mark edit refuses an unreadable target and leaves the saved file unchanged', () => {
  const files = memFolder();
  const original = '{"prefs":{"qaSeen":{"question":{"saved":"work"}}}}';
  files.write('preferences.json', original);
  const { store } = make();
  const local = hostPreferences(files, vi.fn());
  const reopened = new Store({ ...store.services, local });
  const result = reopened.savePrefs({ qaSeen: { question: 'seen' } });
  expect(result).toMatchObject({ ok: false });
  expect(JSON.stringify(result)).toContain('The stored mark for question is unreadable');
  expect(files.read('preferences.json')).toBe(original);
});

test('an exclusive host sets aside a malformed heartbeat before stamping its own', () => {
  const files = memFolder();
  const original = '{ "alive": {"window": {"at": "2026-12-01"}} }';
  files.write('heartbeat.json', original);
  const preferences = hostPreferences(files, vi.fn(), true);
  const heartbeat = { active: '2026-12-01T00:00:01.000Z' };
  expect(preferences.write('alive', heartbeat)).toMatchObject({ ok: true });
  const copies = files.list().filter((name) => name.startsWith('heartbeat.json.damaged-'));
  expect(copies.map((name) => files.read(name))).toEqual([original]);
  expect(JSON.parse(files.read('heartbeat.json')!)).toEqual({ alive: heartbeat });
});
