import { expect, test, vi } from 'vitest';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { memFolder } from '../adapters/memFolder';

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
    ok: false, error: { kind: 'storageFull', cause: 'preference volume refused the replacement blocks' },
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
  const read = vi.spyOn(files, 'read').mockImplementationOnce(() => {
    throw new Error('File unavailable');
  });
  const preferences = hostPreferences(files, vi.fn());
  expect(await preferences.write('prefs', { model: 'thorough' })).toMatchObject({ ok: false });
  read.mockRestore();
  expect(files.read('preferences.json')).toBe(original);
});
