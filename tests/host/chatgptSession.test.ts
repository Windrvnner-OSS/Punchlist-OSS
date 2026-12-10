// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { replaceFile } from '../../src/backend/temporaryFile.mjs';
import { fileSession } from '../../src/host/chatgptSession';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { errorText } from '../../src/domain/result';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';
import { standInForLoopback } from './oauthStandIn';

describe('file session', () => {
  const session = { hostId: 'urn:uuid:test', clientId: 'oaiapp_test', refreshToken: 'test-refresh' };
  let folder: string;
  beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'session-')); }, processTimeout);
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }), processTimeout);
  const file = () => path.join(folder, 'nested', 'account-session.json');

  it('is read back by a new store on the same file, as after a host restart', () => {
    fileSession(file()).write(session);
    expect(fileSession(file()).read()).toEqual(session);
  }, processTimeout);

  it('keeps the file for its owner only where the system has file modes', () => {
    fileSession(file()).write(session);
    // Windows has no such modes; its folder rules apply instead
    if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  }, processTimeout);

  it('leaves no working files beside the saved one', () => {
    const store = fileSession(file());
    store.write(session);
    store.write({ ...session, refreshToken: 'next' });
    expect(fs.readdirSync(path.dirname(file()))).toEqual(['account-session.json']);
  }, processTimeout);

  it('reads nothing when there is no file', () => {
    expect(fileSession(file()).read()).toBeUndefined();
  }, processTimeout);

  it.each([false, true])('restores a sign-in written before the move (copy fallback: %s)', (copyFallback) => {
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), '{"hostId":', { mode: 0o600 });
    const rename = fs.renameSync;
    const move = vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      fs.writeFileSync(file(), JSON.stringify(session), { mode: 0o600 });
      rename(from, to);
    });
    const link = copyFallback ? vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Hard links are unsupported'), { code: 'EOPNOTSUPP' });
    }) : undefined;
    try {
      expect(fileSession(file()).read()).toEqual(session);
      expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual(session);
      expect(fs.readdirSync(path.dirname(file()))).toEqual(['account-session.json']);
      if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    } finally {
      link?.mockRestore();
      move.mockRestore();
    }
  });

  it.each(['', 'not json', '{}', '{"hostId":5}', '{"hostId":""}', '{"hostId":"urn:uuid:x","refreshToken":7}'])(
    'treats an unusable file (%j) as signed out and sets it aside before replacement', (content) => {
      fs.mkdirSync(path.dirname(file()));
      fs.writeFileSync(file(), content);
      const store = fileSession(file());
      expect(store.read()).toBeUndefined();
      store.write(session);
      expect(fileSession(file()).read()).toEqual(session);
    }, processTimeout);

  it.each([
    ['read', 'EACCES: permission denied, read'],
    ['move', 'EPERM: operation not permitted, rename'],
  ])('names the saved sign-in and what to do after a refused %s', (step, osError) => {
    fs.mkdirSync(path.dirname(file()));
    const original = '{"hostId":';
    fs.writeFileSync(file(), original);
    const refused = () => {
      throw Object.assign(new Error(osError), { code: osError.split(':')[0] });
    };
    const spy = step === 'read' ? vi.spyOn(fs, 'readFileSync') : vi.spyOn(fs, 'renameSync');
    const unreadable = () => step === 'read' ? fileSession(file()).read() : fileSession(file()).write(session);
    let message: string;
    try {
      spy.mockImplementationOnce(refused);
      try {
        unreadable();
        message = '';
      } catch (error) {
        message = errorText(error);
      }
    } finally {
      spy.mockRestore();
    }
    expect.soft(message).toContain(file());
    expect.soft(message).toContain(osError);
    expect.soft(message).toContain('The saved sign-in could not be read');
    expect.soft(message).toContain('permissions or move it away');
    expect.soft(message).toContain('sign-in starts fresh');
    expect.soft(message).toContain('login --logout cannot clear an unreadable sign-in file.');
    expect(fs.readFileSync(file(), 'utf8')).toBe(original);
  });

  it('Unreadable sign-in is not replaced', () => {
    fs.mkdirSync(path.dirname(file()));
    for (const content of ['{"hostId":', '{"hostId":5}']) {
      fs.writeFileSync(file(), content, { mode: 0o600 });
      const store = fileSession(file());
      const move = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('Move refused'), { code: 'EPERM' });
      });
      try {
        expect(() => {
          try {
            store.write(session);
          } catch (error) {
            throw new Error(errorText(error), { cause: error });
          }
        }).toThrow('Move refused');
        expect(fs.readFileSync(file(), 'utf8')).toBe(content);
      } finally {
        move.mockRestore();
      }
      store.write(session);
      const backups = fs.readdirSync(path.dirname(file())).filter((name) => name.includes('.damaged-'));
      expect(backups.some((name) => fs.readFileSync(path.join(path.dirname(file()), name), 'utf8') === content))
        .toBe(true);
    }
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Read refused'), { code: 'EIO' });
    });
    try {
      expect(() => fileSession(file()).write({ ...session, refreshToken: 'next' })).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({
          cause: expect.objectContaining({ message: 'Read refused' }),
        }) }),
      );
    } finally {
      read.mockRestore();
    }
    expect(fileSession(file()).read()).toEqual(session);
  });

  it('logs the original syntax error without changing it', () => {
    const content = '{"hostId":';
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), content);
    const original = new SyntaxError('Unexpected end of JSON input');
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text === content) throw original;
      return parse(text, reviver);
    });
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    try {
      expect(fileSession(file()).read()).toBeUndefined();
      expect.soft(notes.map(({ text }) => text).join('\n')).toContain('Unexpected end of JSON input');
      expect(original.message).toBe('Unexpected end of JSON input');
    } finally {
      installErrorNotes(undefined);
      spy.mockRestore();
    }
  });

  it('retains the unmodified parser cause when set-aside fails without rendering credential excerpts', () => {
    const content = '{"hostId":"local","refreshToken":SYNTHETIC_CREDENTIAL}';
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), content);
    const original = new SyntaxError('Unexpected token, "SYNTHETIC_CREDENTIAL" is not valid JSON');
    const parse = JSON.parse;
    const parser = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text === content) throw original;
      return parse(text, reviver);
    });
    const move = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Move refused'), { code: 'EPERM' });
    });
    try {
      expect(() => {
        try {
          fileSession(file()).read();
        } catch (error) {
          const rendered = errorText(error);
          expect(rendered).toContain('Move refused');
          expect(rendered).not.toContain('SYNTHETIC_CREDENTIAL');
          throw error;
        }
      }).toThrow(expect.objectContaining({
        cause: expect.objectContaining({ cause: expect.objectContaining({ cause: original }) }),
      }));
      expect(original.message).toContain('SYNTHETIC_CREDENTIAL');
    } finally {
      move.mockRestore();
      parser.mockRestore();
    }
  });

  it('backs up malformed sign-in bytes without printing credential excerpts in the recovery note', () => {
    const content = '{"hostId":"local","refreshToken":SYNTHETIC_CREDENTIAL}';
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), content);
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    try {
      expect(fileSession(file()).read()).toBeUndefined();
      const logged = notes.map(({ text }) => text).join('\n');
      expect(logged).toContain('invalid JSON');
      expect(logged).not.toContain('SYNTHETIC');
      const directory = path.dirname(file());
      const copies = fs.readdirSync(directory).filter((name) => name !== path.basename(file()));
      expect(copies.some((name) => fs.readFileSync(path.join(directory, name), 'utf8') === content)).toBe(true);
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('keeps only the three session fields', () => {
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), JSON.stringify({ ...session, extra: 'x' }));
    expect(fileSession(file()).read()).toEqual(session);
  }, processTimeout);

  it('refuses a write it cannot save, but the running host keeps the session in memory', () => {
    fs.writeFileSync(path.join(folder, 'nested'), 'a file where the folder should be');
    const store = fileSession(file());
    expect(() => store.write(session)).toThrow();
    expect(store.read()).toEqual(session);
    expect(fileSession(file()).read()).toBeUndefined();
  }, processTimeout);

  it('still has the saved token after a removal that failed to save, so a retry saves it again', () => {
    fileSession(file()).write(session);
    let failing = true;
    const store = fileSession(file(), (target, data, options) => {
      if (failing) throw new Error('locked');
      replaceFile(target, data, options);
    });
    expect(() => store.write({ hostId: session.hostId, clientId: session.clientId })).toThrow('locked');
    expect(store.read()?.refreshToken).toBe('test-refresh');
    failing = false;
    store.write({ hostId: session.hostId, clientId: session.clientId });
    expect(fileSession(file()).read()?.refreshToken).toBeUndefined();
  }, processTimeout);

  it('keeps a rotated token in memory when its save failed', () => {
    const store = fileSession(file(), () => { throw new Error('locked'); });
    expect(() => store.write(session)).toThrow('locked');
    expect(store.read()).toEqual(session);
  }, processTimeout);

  it('does not put the saved tokens in a write error', () => {
    fs.writeFileSync(path.join(folder, 'nested'), 'blocked');
    expect(() => fileSession(file()).write(session)).toThrow(/^(?!.*test-refresh)/s);
  }, processTimeout);
});

describe('account session after pasted approval', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(spent: boolean) {
    standInForLoopback();
    const { store } = memoryStore();
    const identity = standIn();
    const controller = new AbortController();
    if (spent) {
      store.write({ hostId: 'urn:uuid:test', clientId: ISSUED, refreshToken: 'spent' });
      identity.tokenReplies.push(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    }
    let paste!: (address: string) => boolean;
    const run = (fetcher = identity.fetch) => chatgptSignIn({ store, fetch: fetcher, issuer: ISSUER, port: 0 }, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      pasted: (submit) => { paste = submit; },
      async openBrowser(address) {
        const link = new URL(address);
        if (spent) expect(store.read()).toEqual({ hostId: 'urn:uuid:test', clientId: ISSUED });
        identity.tokenReplies.push(() => ({ body: tokenReply({ nonce: link.searchParams.get('nonce')! }) }));
        const callback = new URL(link.searchParams.get('redirect_uri')!);
        callback.search = new URLSearchParams({
          state: link.searchParams.get('state')!, code: 'authorization-code', client_id: ISSUED,
        }).toString();
        expect(paste(callback.href)).toBe(true);
      },
    });
    return { store, identity, controller, run };
  }

  it.each([false, true])('stores only refresh credentials after pasted approval (spent refresh: %s)', async (spent) => {
    const { store, identity, run } = setup(spent);
    expect((await run()).token).toBe('access-1');
    expect(identity.tokenBodies.map((body) => body.get('grant_type')))
      .toEqual(spent ? ['refresh_token', 'authorization_code'] : ['authorization_code']);
    const kept = store.read()!;
    expect(Object.keys(kept).sort()).toEqual(['clientId', 'hostId', 'refreshToken']);
    expect(kept).toEqual({ hostId: expect.stringMatching(/^urn:uuid:/), clientId: ISSUED, refreshToken: 'refresh-1' });
  });

  it('discards a browser credential when its attempt is cancelled during ID token verification', async () => {
    const { store, identity, controller, run } = setup(false);
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url) === `${ISSUER}/jwks`) controller.abort();
      return identity.fetch(url, init);
    };
    await expect(run(fetcher)).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.read()).toStrictEqual({ hostId: expect.stringMatching(/^urn:uuid:/) });
  });
});
