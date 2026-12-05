// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionFile } from '../../src/desktop/chatgptSession';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { ISSUED, ISSUER, standIn, tokenReply } from './chatgptStandIn';

// The registered callback address is delivered through OAuth's pasted callback, not an actual socket.
vi.mock('node:http', async (actual) => {
  const { EventEmitter } = await import('node:events');
  return {
    ...await actual<typeof import('node:http')>(),
    createServer() {
      const server = new EventEmitter();
      return Object.assign(server, {
        listen() { queueMicrotask(() => server.emit('listening')); },
        address: () => ({ port: 49152 }),
        close() {},
        closeAllConnections() {},
      });
    },
  };
});

const dirs: string[] = [];
const scratch = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'session-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** a stand-in for the PC's encryption that is not a no-op: the bytes are reversed */
const crypt = (available = true) => ({
  available: () => available,
  encrypt: (t: string) => Buffer.from([...Buffer.from(t)].reverse()),
  decrypt: (b: Buffer) => Buffer.from([...b].reverse()).toString(),
});
const SESSION = { hostId: 'urn:uuid:x', clientId: ISSUED, refreshToken: 'refresh-secret' };

describe('the kept ChatGPT account session', () => {
  it('reads back what was written, with no token in the clear on disk', () => {
    const dir = scratch();
    const store = sessionFile(dir, crypt());
    store.write(SESSION);
    expect(sessionFile(dir, crypt()).read()).toEqual(SESSION);
    expect(fs.readFileSync(path.join(dir, 'chatgpt-session.bin')).toString()).not.toContain('refresh-secret');
    expect(fs.readdirSync(dir)).toEqual(['chatgpt-session.bin']);
  });

  it.each([false, true])('stores only refresh credentials after browser sign-in (spent refresh: %s)', async (spent) => {
    const dir = scratch();
    const store = sessionFile(dir, crypt());
    const s = standIn();
    if (spent) {
      store.write(SESSION);
      s.tokenReplies.push(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    }
    let paste!: (address: string) => boolean;
    let hostId: string | null = null;
    const credential = await chatgptSignIn({ store, fetch: s.fetch, issuer: ISSUER, port: 0 }, {
      signal: AbortSignal.timeout(5000),
      pasted: (submit) => { paste = submit; },
      async openBrowser(address) {
        const link = new URL(address);
        const callback = new URL(link.searchParams.get('redirect_uri')!);
        hostId = link.searchParams.get('ext_agent_host_id');
        if (spent) {
          expect(hostId).toBe(SESSION.hostId);
          expect(store.read()?.refreshToken).toBeUndefined();
        }
        s.tokenReplies.push(() => ({ body: tokenReply({ nonce: link.searchParams.get('nonce')! }) }));
        callback.search = new URLSearchParams({
          state: link.searchParams.get('state')!, code: 'authorization-code', client_id: ISSUED,
        }).toString();
        expect(paste(callback.href)).toBe(true);
      },
    });
    expect(credential.token).toBe('access-1');
    expect(hostId).toMatch(/^urn:uuid:/);
    expect(s.tokenBodies.map((body) => body.get('grant_type')))
      .toEqual(spent ? ['refresh_token', 'authorization_code'] : ['authorization_code']);
    const expected = { hostId, clientId: ISSUED, refreshToken: 'refresh-1' };
    expect(store.read()).toStrictEqual(expected);
    const written = crypt().decrypt(fs.readFileSync(path.join(dir, 'chatgpt-session.bin')));
    expect(JSON.parse(written.split('\n')[1])).toStrictEqual(expected);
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
