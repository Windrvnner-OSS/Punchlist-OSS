// @vitest-environment node
// A pasted key is checked with the model service before it is taken (decisions: "Intelligence sign-in"): only a key the
// service confirms is taken; a refused one is said to be refused, and no answer, a slow one or an answer that is not the
// service's leaves the key untaken, with Retry. Run against a stand-in of the service's key check on this PC (never a real one).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkKey } from '../../src/backend/keyCheck';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const canary = 'sk-test-CANARY';

let answer: 'ok' | 'refused' | 'error' | 'html' | 'slow' = 'ok';
const server = http.createServer((_req, res) => {
  if (answer === 'slow') return;                                         // never answers
  if (answer === 'refused') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid key"}}'); return; }
  if (answer === 'error') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"api_error","message":"internal"}}'); return; }
  if (answer === 'html') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('<html>Sign in to the proxy</html>'); return; }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[],"has_more":false,"first_id":null,"last_id":null}');
});
let was: string | undefined;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  was = process.env.ANTHROPIC_BASE_URL; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); if (was === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = was; });
const probe = (token: Parameters<typeof claudeService>[0]['key']) =>
  claudeService({ key: token, models: claudeTiers, maxRetries: 0 });

describe('checking a pasted key', () => {
  it('takes only a key the service confirms', async () => {
    answer = 'ok';
    expect(await checkKey(canary, probe)).toBe('ok');
    answer = 'refused';
    expect(await checkKey(canary, probe)).toBe('refused');
  });
  it('a server error or a page that is not the service does not confirm the key', async () => {
    answer = 'error';
    expect(await checkKey(canary, probe)).not.toBe('ok');
    answer = 'html';
    expect(await checkKey(canary, probe)).toBe('unchecked');
  });
  it('no answer in time is as good as none', async () => {
    answer = 'slow';
    expect(await checkKey(canary, probe, 200)).toBe('unreachable');
  });
  it('any other failure of the check (a fault on the way) leaves the key untaken', async () => {
    const probe = () => ({
      async checkSignIn() {
        throw new SyntaxError('Unexpected token <');
      },
    });
    expect(await checkKey(canary, probe)).toBe('unchecked');
  });
});
