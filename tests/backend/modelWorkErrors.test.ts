import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { nodeSession } from '../../src/backend/session';
import { UnreadCheckRecords } from '../../src/backend/aiRepositoryReads';
import type { ModelService } from '../../src/backend/service';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { tmp } from './docsKit';
import { Mem } from '../adapters/memRepo';
import { expectOk } from '../expectOk';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

describe('the model-work errors keep the real cause', () => {
  it('a models() failure that is not a sign-out says why the service was not reached', async () => {
    const service = {
      models: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9'); },
      whoami: async () => ({ name: 'x' }),
    } as unknown as ModelService;
    const loaded = await nodeSession({ service, local: new Mem(), signedOut: () => false }).load();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error.message).toContain('ECONNREFUSED');
  });

  it('an unread check record keeps the error it came from', () => {
    const cause = new Error('disk');
    const error = new UnreadCheckRecords({ kind: 'failed', message: 'x' }, { cause });
    expect(error.cause).toBe(cause);
  });
});

it.each([
  ['{"name":"Last Service User"}', { name: 'Last Service User', initials: 'LU' }],
  [undefined, { name: 'pc.user', initials: 'PU' }],
])('opens offline with the local identity from %s and no models', (profile, user) => {
  const local = new Mem();
  if (profile !== undefined) local.write('profile.json', profile);
  const service = {
    models: async () => { throw new Error('offline'); },
    whoami: async () => ({ name: 'Service User' }),
  } as unknown as ModelService;
  expect(nodeSession({ service, local, signedIn: () => 'pc.user' }).offline()).toMatchObject({
    ok: true, value: { user, models: [], defaultModel: '' },
  });
});

it('an empty model catalog explains why the service is unavailable', async () => {
  const service = {
    models: async () => ({ models: [] }),
    whoami: async () => ({ name: 'Service User' }),
  } as unknown as ModelService;
  expect(await nodeSession({ service, local: new Mem() }).load()).toMatchObject({
    ok: false, error: { kind: 'unreachable', message: expect.stringContaining('offers no models.') },
  });
});


it('sets a damaged profile aside with its display name and decoder cause before updating last seen', () => {
  const local = nodeFolder(tmp());
  const damaged = '{"name":"Saved Display Name","lastSeen":';
  local.write('profile.json', damaged);
  const notes: ErrorNote[] = [];
  const service = {
    models: async () => ({ models: [] }),
    whoami: async () => ({ name: 'Service User' }),
  } as unknown as ModelService;
  installErrorNotes((note) => notes.push(note));
  try {
    expectOk(nodeSession({ service, local, signedIn: () => 'pc.user' }).offline());
    const backup = local.list().find((name) => name.startsWith('profile.json.damaged-'));
    expect(backup && local.read(backup)).toBe(damaged);
    expect(notes[0]?.text).toContain(backup);
    expect(notes[0]?.text).toContain('JSON');
    expect(JSON.parse(local.read('profile.json')!)).toHaveProperty('lastSeen');
  } finally {
    installErrorNotes(undefined);
  }
});


it('does not write a default profile when setting the damaged file aside fails', () => {
  const root = tmp();
  const disk = nodeFolder(root);
  const damaged = '{"name":"Saved Display Name","lastSeen":';
  disk.write('profile.json', damaged);
  const refusal = new Error('Profile move refused');
  const local = { ...disk, move: () => { throw refusal; } };
  const notes: ErrorNote[] = [];
  const service = {
    models: async () => ({ models: [] }),
    whoami: async () => ({ name: 'Service User' }),
  } as unknown as ModelService;
  installErrorNotes((note) => notes.push(note));
  try {
    expectOk(nodeSession({ service, local, signedIn: () => 'pc.user' }).offline());
    expect(disk.read('profile.json')).toBe(damaged);
    expect(notes[0]?.text).toContain(refusal.message);
    expect(notes[0]?.text).toContain(path.join(root, 'profile.json'));
    expect(notes[0]?.text).toContain('JSON');
  } finally {
    installErrorNotes(undefined);
  }
});

it('names the profile file when saving last seen is refused', () => {
  const root = tmp();
  const disk = nodeFolder(root);
  const original = '{"name":"Saved Display Name","lastSeen":"2026-12-01T00:00:00.000Z"}';
  disk.write('profile.json', original);
  const local = { ...disk, write: () => { throw new Error('ENOSPC: no space left on device, write'); } };
  const service = {} as ModelService;
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    expectOk(nodeSession({ service, local }).offline());
    expect(notes[0]?.text).toContain(path.join(root, 'profile.json'));
    expect(notes[0]?.text).toContain('ENOSPC: no space left on device, write');
    expect(disk.read('profile.json')).toBe(original);
  } finally {
    installErrorNotes(undefined);
  }
});

it('the signed-in name is exactly what the who-am-I call returned, spaces included', async () => {
  const service = {
    models: async () => ({ models: [{ id: 'm', name: 'M' }], default: 'm', fast: 'm', standard: 'm', thorough: 'm' }),
    whoami: async () => ({ name: ' jdoe@example.com ' }),
  } as unknown as ModelService;
  const loaded = await nodeSession({ service, local: new Mem() }).load();
  expectOk(loaded);
  expect(loaded.value.user.name).toBe(' jdoe@example.com ');
});
