// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatgptSession, sessionFile } from '../../src/host/chatgptSession';
import { userCrypt } from '../../src/host/credentialCrypt';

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

  it('uses only memory when OS credential encryption is unavailable', () => {
    const dir = scratch();
    const run = vi.fn(() => { throw new Error('No Windows process should run on Linux.'); });
    const store = chatgptSession(dir, userCrypt('linux', run));
    store.write(SESSION);
    expect(store.read()).toEqual(SESSION);
    expect(chatgptSession(dir, userCrypt('linux', run)).read()).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('only keeps the session across hosts when the native user cipher can protect it', () => {
    const dir = scratch();
    const store = chatgptSession(dir, userCrypt());
    store.write(SESSION);
    expect(store.read()).toEqual(SESSION);
    const restarted = chatgptSession(dir, userCrypt());
    if (process.platform === 'win32') {
      expect(restarted.read()).toEqual(SESSION);
      expect(fs.readFileSync(path.join(dir, 'chatgpt-session.bin')).includes(SESSION.refreshToken)).toBe(false);
    } else {
      expect(restarted.read()).toBeUndefined();
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });

  it('sends session secrets to the current user DPAPI service over stdin, not process arguments', () => {
    const dir = scratch();
    // A cipher stand-in makes it possible to observe exactly which bytes cross the OS boundary.
    const run = vi.fn<NonNullable<Parameters<typeof userCrypt>[1]>>((_file, args, { input }) => {
      expect(args.join(' ')).toContain('::CurrentUser');
      expect(args.join(' ')).not.toContain(SESSION.refreshToken);
      const bytes = Buffer.from(String(input), 'base64');
      return {
        status: 0, signal: null, pid: 1, stderr: '',
        stdout: bytes.reverse().toString('base64'), output: [],
      };
    });
    const first = chatgptSession(dir, userCrypt('win32', run));
    first.write(SESSION);
    const protectedBytes = fs.readFileSync(path.join(dir, 'chatgpt-session.bin'));
    expect(protectedBytes.includes(SESSION.refreshToken)).toBe(false);
    expect(chatgptSession(dir, userCrypt('win32', run)).read()).toEqual(SESSION);
    expect(run.mock.calls[0][1].join(' ')).toContain('::Protect(');
    expect(run.mock.calls[1][1].join(' ')).toContain('::Unprotect(');
  });
});
