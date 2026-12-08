import { Duplex, duplexPair, PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { answerPublicHello, receivePublicHello } from '../../src/host/publicHello';
import {
  FILE_CHUNK_BYTES, MAX_FRAME_BYTES, MAX_HELLO_BYTES, readFrames, WIRE_VERSION, writeFrame,
} from '../../src/host/socketFrames';

const key = Buffer.alloc(32, 0x72);
const readKey = async () => key;
const client = {
  kind: 'publicClientHello', version: WIRE_VERSION, installId: 'install', challenge: 'ab'.repeat(32),
} as const;
const host = {
  kind: 'publicHostHello', version: WIRE_VERSION, installId: 'install', epoch: 'epoch', proof: 'ac'.repeat(32),
} as const;
const hostProof = { installId: host.installId, epoch: host.epoch, key };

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
    const result = receivePublicHello(peer, readFrames(peer), host.installId, readKey);
    expect((await readFrames(remote).next()).value).toMatchObject({ kind: 'publicClientHello' });
    expect(await atHelloDeadline(result)).toMatchObject({ code: 'ETIMEDOUT' });
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('the hello deadline settles a stalled host write after a valid client hello arrives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const peer = new Duplex({ read() {}, write() {} });
  try {
    peer.push(JSON.stringify(client) + '\n');
    const result = answerPublicHello(peer, readFrames(peer), hostProof);
    expect(await atHelloDeadline(result)).toMatchObject({ code: 'ETIMEDOUT' });
  } finally {
    peer.destroy();
  }
});

test('a successful public hello clears its deadline and leaves the socket useful', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const [peer, remote] = duplexPair();
  try {
    const frames = readFrames(peer);
    const response = answerPublicHello(remote, readFrames(remote), hostProof);
    await expect(receivePublicHello(peer, frames, host.installId, readKey)).resolves.toMatchObject({
      kind: 'publicHostHello', epoch: host.epoch, installId: host.installId,
    });
    await response;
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

const request = { kind: 'request', id: 'catalog request', method: 'catalog.describe', payload: null } as const;
const requestLine = JSON.stringify(request);

test('the hello and consecutive coalesced requests can each use their exact byte allowance', async () => {
  const [peer, remote] = duplexPair();
  try {
    const hello = JSON.stringify(client);
    const frames = readFrames(peer, Buffer.byteLength(hello), Buffer.byteLength(requestLine));
    remote.write(`${hello}\n${requestLine}\n${requestLine}\n`);
    await answerPublicHello(peer, frames, hostProof);
    expect((await readFrames(remote).next()).value).toMatchObject({ kind: 'publicHostHello', epoch: host.epoch });
    expect((await frames.next()).value).toEqual(request);
    expect((await frames.next()).value).toEqual(request);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test.each(['', '\n'])('rejects aggregate request bytes over the allowance before decoding (%j)', async (end) => {
  const [peer, remote] = duplexPair();
  try {
    const frames = readFrames(peer, MAX_HELLO_BYTES, Buffer.byteLength(requestLine));
    await writeFrame(remote, client);
    expect((await frames.next()).value).toEqual(client);
    const next = frames.next().catch((error: unknown) => error);
    remote.write(requestLine);
    await new Promise((done) => setImmediate(done));
    remote.write(` ${end}`);
    await new Promise((done) => setImmediate(done));
    const result = await Promise.race([next, Promise.resolve('still reading')]);
    expect(result).toMatchObject({ message: 'Socket frame exceeds the byte allowance' });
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
    await expect(Promise.race([next, Promise.resolve('still reading')])).resolves.toBe('still reading');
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
  ['retired GUI protocol', { ...client, version: 3 }],
  ['previous catalog-only protocol', { ...client, version: 4 }],
  ['version', { ...client, version: WIRE_VERSION + 1 }],
  ['install ID', { ...client, installId: 'other' }],
  ['missing challenge', { kind: 'publicClientHello', version: WIRE_VERSION, installId: client.installId }],
  ['short challenge', { ...client, challenge: 'ab' }],
  ['added epoch', { ...client, epoch: host.epoch }],
  ['wrong role', host],
  ['EOF', null],
  ['request before hello', { kind: 'request', id: '1', method: 'catalog.describe', payload: null }],
] as const)('rejects a public client hello with %s without replying', async (_label, incoming) => {
  const [peer, remote] = duplexPair();
  const received: Buffer[] = [];
  remote.on('data', (chunk) => received.push(chunk));
  try {
    if (incoming) remote.write(JSON.stringify(incoming) + '\n');
    else remote.end();
    await expect(answerPublicHello(peer, readFrames(peer), hostProof)).rejects.toThrow();
    expect(received).toEqual([]);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('the hello deadline covers local proof verification after the host replies', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const [peer, remote] = duplexPair();
  try {
    let began!: (signal: AbortSignal) => void;
    const verifying = new Promise<AbortSignal>((resolve) => { began = resolve; });
    const response = answerPublicHello(remote, readFrames(remote), hostProof);
    const result = receivePublicHello(peer, readFrames(peer), host.installId, async (signal) => {
      began(signal);
      return new Promise(() => undefined);
    });
    await response;
    const signal = await verifying;
    expect(await atHelloDeadline(result)).toMatchObject({ message: 'Invalid public host proof.' });
    expect(signal.aborted).toBe(true);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('a proof refusal keeps why the local key could not be read, and that verification ran out of time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const [peer, remote] = duplexPair();
  const [peerTwo, remoteTwo] = duplexPair();
  try {
    const response = answerPublicHello(remote, readFrames(remote), hostProof);
    const unreadable = receivePublicHello(peer, readFrames(peer), host.installId, async () => {
      throw new Error('Unprotect failed: access denied');
    });
    await response;
    await expect(unreadable).rejects.toMatchObject({
      message: 'Invalid public host proof.', cause: { message: 'Unprotect failed: access denied' },
    });
    const responseTwo = answerPublicHello(remoteTwo, readFrames(remoteTwo), hostProof);
    const slow = receivePublicHello(peerTwo, readFrames(peerTwo), host.installId, () => new Promise(() => undefined));
    await responseTwo;
    expect(await atHelloDeadline(slow)).toMatchObject({
      message: 'Invalid public host proof.', cause: { message: 'Socket hello timed out' },
    });
  } finally {
    peer.destroy();
    remote.destroy();
    peerTwo.destroy();
    remoteTwo.destroy();
  }
});

test('reads split UTF-8 and coalesced envelopes', async () => {
  const peer = new PassThrough();
  const hello = host;
  const response = { kind: 'response', id: 'unicode', payload: '🙂' };
  const encoded = Buffer.from(`${JSON.stringify(response)}\n${JSON.stringify(hello)}\n`);
  const split = encoded.indexOf(Buffer.from('🙂')) + 1;
  const frames = readFrames(peer);
  const first = frames.next();
  peer.write(encoded.subarray(0, split));
  await new Promise((done) => setImmediate(done));
  peer.end(encoded.subarray(split));
  expect(await first).toEqual({ value: response, done: false });
  expect(await frames.next()).toEqual({ value: hello, done: false });
  expect((await frames.next()).done).toBe(true);
});

test.each([
  ['incomplete', '{"kind":"hello","version":1}', /Incomplete socket frame/],
  ['bad version envelope', '{"kind":"publicHostHello","version":"1"}\n', /version/],
  ['unknown method', '{"kind":"request","id":"1","method":"other","payload":null}\n', /method/],
  ['old discovery', '{"kind":"request","id":"1","method":"describe","payload":null}\n', /method/],
  ['raw service call', '{"kind":"request","id":"1","method":"call","payload":null}\n', /method/],
  ['old subscription', '{"kind":"request","id":"1","method":"on","payload":null}\n', /method/],
  ['unsolicited event', '{"kind":"event","topic":"ready","payload":null}\n', /kind/],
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

test.each([0, FILE_CHUNK_BYTES])('round trips a staged file chunk with %i decoded bytes', async (size) => {
  const [peer, remote] = duplexPair();
  const bytes = Buffer.alloc(size, 0xa7);
  const request = {
    kind: 'request', method: 'catalog.stageFile',
    payload: { name: 'Données été.xlsx', offset: 0, last: false }, id: 'stage', bytes,
  } as const;
  try {
    const frames = readFrames(peer, MAX_HELLO_BYTES, MAX_FRAME_BYTES);
    await writeFrame(remote, client);
    expect((await frames.next()).value).toEqual(client);
    const reading = frames.next();
    await writeFrame(remote, request);
    const { value } = await reading;
    expect(value).toMatchObject({ kind: 'request', method: request.method, payload: request.payload });
    expect(Buffer.compare(value.bytes, bytes)).toBe(0);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('a lifecycle hello is answered across wire versions and a catalog hello is not', async () => {
  const [peer, remote] = duplexPair();
  const [other, otherRemote] = duplexPair();
  const older = { ...client, version: WIRE_VERSION - 1 };
  try {
    await writeFrame(remote, { ...older, lifecycle: true });
    await expect(answerPublicHello(peer, readFrames(peer), hostProof)).resolves.toBe(true);
    expect((await readFrames(remote).next()).value).toMatchObject({ kind: 'publicHostHello', version: WIRE_VERSION });
    await writeFrame(otherRemote, older);
    await expect(answerPublicHello(other, readFrames(other), hostProof)).rejects.toThrow('wire version');
  } finally {
    for (const end of [peer, remote, other, otherRemote]) end.destroy();
  }
});
