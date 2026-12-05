// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionFile } from '../../src/desktop/chatgptSession';

const dirs: string[] = [];
const scratch = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'session-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** a stand-in for the PC's encryption that is not a no-op: the bytes are reversed */
const crypt = (available = true) => ({
  available: () => available,
  encrypt: (t: string) => Buffer.from([...Buffer.from(t)].reverse()),
  decrypt: (b: Buffer) => Buffer.from([...b].reverse()).toString(),
});
const SESSION = { hostId: 'urn:uuid:x', clientId: 'oaiapp_1', refreshToken: 'refresh-secret', idToken: 'id-secret' };

describe('the kept ChatGPT account session', () => {
  it('reads back what was written, with no token in the clear on disk', () => {
    const dir = scratch();
    const store = sessionFile(dir, crypt());
    store.write(SESSION);
    expect(sessionFile(dir, crypt()).read()).toEqual(SESSION);
    expect(fs.readFileSync(path.join(dir, 'chatgpt-session.bin')).toString()).not.toContain('refresh-secret');
    expect(fs.readdirSync(dir)).toEqual(['chatgpt-session.bin']);
  });

  it('fails the write, and keeps the earlier session, when encryption is unavailable or the write fails', () => {
    const dir = scratch();
    sessionFile(dir, crypt()).write(SESSION);
    expect(() => sessionFile(dir, crypt(false)).write({ hostId: 'urn:uuid:y' })).toThrow();
    const failing = { ...crypt(), encrypt: () => { throw new Error('no space'); } };
    expect(() => sessionFile(dir, failing).write({ hostId: 'urn:uuid:y' })).toThrow('no space');
    expect(sessionFile(dir, crypt()).read()).toEqual(SESSION);
    expect(fs.readdirSync(dir)).toEqual(['chatgpt-session.bin']);
  });

  it('reads nothing from a missing, unreadable or foreign file', () => {
    const dir = scratch();
    expect(sessionFile(dir, crypt()).read()).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'chatgpt-session.bin'), 'not a session');
    expect(sessionFile(dir, crypt()).read()).toBeUndefined();
  });
});
