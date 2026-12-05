import { Duplex, duplexPair, PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { handshake, readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';

const client = { kind: 'hello', version: WIRE_VERSION, installId: 'install', epoch: null } as const;
const host = { ...client, epoch: 'epoch' };

afterEach(() => { vi.useRealTimers(); });

async function atHelloDeadline(result: Promise<unknown>) {
  const settled = result.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5_000);
  return Promise.race([settled, Promise.resolve('still waiting')]);
}

test('the hello deadline settles a stalled read even after the write completes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const [peer, remote] = duplexPair();
  try {
    const result = handshake(peer, readFrames(peer), client);
    expect((await readFrames(remote).next()).value).toEqual(client);
    expect(await atHelloDeadline(result)).toMatchObject({ code: 'ETIMEDOUT' });
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('the hello deadline settles a stalled write after a valid hello arrives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const peer = new Duplex({ read() {}, write() {} });
  try {
    peer.push(`${JSON.stringify(host)}\n`);
    const result = handshake(peer, readFrames(peer), client);
    expect(await atHelloDeadline(result)).toMatchObject({ code: 'ETIMEDOUT' });
  } finally {
    peer.destroy();
  }
});

test('a successful hello clears its deadline and leaves the socket useful', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const [peer, remote] = duplexPair();
  try {
    const frames = readFrames(peer);
    remote.write(`${JSON.stringify(host)}\n`);
    await expect(handshake(peer, frames, client)).resolves.toEqual(host);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    const reply = { kind: 'response', id: 'catalog request', payload: null } as const;
    await writeFrame(remote, reply);
    expect((await frames.next()).value).toEqual(reply);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('the first-frame allowance leaves a coalesced catalog request intact', async () => {
  const [peer, remote] = duplexPair();
  try {
    const hello = JSON.stringify(client);
    const frames = readFrames(peer, Buffer.byteLength(hello));
    const next = { kind: 'request', id: 'catalog request', method: 'catalog.describe', payload: null } as const;
    remote.write(`${hello}\n${JSON.stringify(next)}\n`);
    await expect(handshake(peer, frames, host)).resolves.toEqual(client);
    expect((await frames.next()).value).toEqual(next);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

const hello = Buffer.from(JSON.stringify({ ...host, epoch: 'é' }));

test('a hello can reach the byte allowance before its newline arrives', async () => {
  const [peer, remote] = duplexPair();
  try {
    const next = readFrames(peer, hello.length).next();
    remote.write(hello.subarray(0, hello.length - 1));
    await new Promise((done) => setImmediate(done));
    remote.write(hello.subarray(hello.length - 1));
    await new Promise((done) => setImmediate(done));
    remote.end('\n');
    await expect(next).resolves.toEqual({ value: { ...host, epoch: 'é' }, done: false });
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test.each(['', '\n'])('rejects aggregate hello bytes over the allowance before decoding (%j)', async (end) => {
  const [peer, remote] = duplexPair();
  try {
    const next = readFrames(peer, hello.length - 1).next().catch((error: unknown) => error);
    remote.write(hello.subarray(0, hello.length - 1));
    await new Promise((done) => setImmediate(done));
    remote.write(Buffer.concat([hello.subarray(hello.length - 1), Buffer.from(end)]));
    await new Promise((done) => setImmediate(done));
    const result = await Promise.race([next, Promise.resolve('still reading')]);
    expect(result).toMatchObject({ message: 'Socket hello exceeds the byte allowance' });
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test.each([
  ['version', client, { ...host, version: WIRE_VERSION + 1 }],
  ['install ID', client, { ...host, installId: 'other' }],
  ['missing fields', client, { kind: 'hello', version: WIRE_VERSION }],
  ['client epoch', host, host],
  ['missing host epoch', client, client],
  ['empty host epoch', client, { ...host, epoch: '' }],
  ['EOF', client, null],
  ['request before hello', client, { kind: 'request', id: '1', method: 'describe', payload: null }],
] as const)('rejects handshake with %s', async (_label, local, incoming) => {
  const [peer, remote] = duplexPair();
  try {
    if (incoming) remote.write(`${JSON.stringify(incoming)}\n`);
    else remote.end();
    await expect(handshake(peer, readFrames(peer), local)).rejects.toThrow();
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('reads split UTF-8 and coalesced envelopes', async () => {
  const peer = new PassThrough();
  const hello = host;
  const event = { kind: 'event', topic: 'ready', payload: '🙂' };
  const encoded = Buffer.from(`${JSON.stringify(event)}\n${JSON.stringify(hello)}\n`);
  const split = encoded.indexOf(Buffer.from('🙂')) + 1;
  const frames = readFrames(peer);
  const first = frames.next();
  peer.write(encoded.subarray(0, split));
  await new Promise((done) => setImmediate(done));
  peer.end(encoded.subarray(split));
  expect(await first).toEqual({ value: event, done: false });
  expect(await frames.next()).toEqual({ value: hello, done: false });
  expect((await frames.next()).done).toBe(true);
});

test.each([
  ['incomplete', '{"kind":"hello","version":1}', /Incomplete socket frame/],
  ['bad version envelope', '{"kind":"hello","version":"1"}\n', /version/],
  ['unknown method', '{"kind":"request","id":"1","method":"other","payload":null}\n', /method/],
  ['invalid bytes', '{"kind":"response","id":"1","payload":null,"bytes":"?"}\n', /base64/],
  ['invalid UTF-8', Buffer.from([0xff, 10]), /UTF-8/i],
])('rejects %s frames', async (_label, encoded, error) => {
  const peer = new PassThrough();
  peer.end(encoded);
  await expect(readFrames(peer).next()).rejects.toThrow(error);
});

test.each([
  ['catalog.describe', null],
  ['catalog.dispatch', { name: 'DeleteQuestion', input: { dealId: 'Project Oak', questionId: 'question' } }],
  ['catalog.confirm', { receipt: 'receipt', answer: { kind: 'cancel' } }],
] as const)('correlates %s requests in socket frames', async (method, payload) => {
  const peer = new PassThrough();
  const request = { kind: 'request', method, payload, id: 'catalog request' } as const;
  await writeFrame(peer, request);
  peer.end();
  expect(await readFrames(peer).next()).toEqual({ value: request, done: false });
});

test.each([0, 4 * 1024 * 1024])('round trips a staged file with %i bytes', async (size) => {
  const [peer, remote] = duplexPair();
  const bytes = Buffer.alloc(size, 0xa7);
  const request = {
    kind: 'request', method: 'catalog.stageFile', payload: { name: 'Données été.xlsx' }, id: 'stage', bytes,
  } as const;
  try {
    const reading = readFrames(peer).next();
    await writeFrame(remote, request);
    const { value } = await reading;
    expect(value).toMatchObject({ kind: 'request', method: request.method, payload: request.payload });
    expect(Buffer.compare(value.bytes, bytes)).toBe(0);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});
