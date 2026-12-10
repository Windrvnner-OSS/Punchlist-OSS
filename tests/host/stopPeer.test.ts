import { duplexPair } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { fail, invalid, ok } from '../../src/domain/result';
import { readFrames } from '../../src/host/socketFrames';
import { hostStopPeer } from '../../src/host/stopPeer';

const request = { kind: 'request', method: 'host.stop', id: 'stop', payload: null } as const;

test('another stop is answered only once the first stop has released the endpoint', async () => {
  const [client, server] = duplexPair();
  const [second, otherServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(otherServer, request);
    const answer = readFrames(second).next();
    const early = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('waiting'), 50))]);
    expect(early).toBe('waiting');
    expect(stop.holds(otherServer)).toBe(true);
    await stop.finish(ok(undefined));
    expect((await answer).value).toMatchObject({ payload: { ok: true, value: 'alreadyStopping' } });
  } finally {
    for (const socket of [client, server, second, otherServer]) socket.destroy();
  }
});

test('a stop that comes after the first stop finished is answered at once', async () => {
  const [client, server] = duplexPair();
  const [late, lateServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.finish(ok(undefined));
    await stop.request(lateServer, request);
    expect((await readFrames(late).next()).value).toMatchObject({ payload: { ok: true, value: 'alreadyStopping' } });
    expect(stop.holds(lateServer)).toBe(false);
  } finally {
    for (const socket of [client, server, late, lateServer]) socket.destroy();
  }
});

test('a waiting peer that is gone does not keep the first stopper from its answer', async () => {
  const [client, server] = duplexPair();
  const [, goneServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(goneServer, request);
    goneServer.destroy();
    const final = readFrames(client).next();
    await stop.finish(ok(undefined));
    expect((await final).value).toMatchObject({ payload: { ok: true } });
  } finally {
    for (const socket of [client, server, goneServer]) socket.destroy();
  }
});

test('a waiting stop hears the failure the shutdown ended in, after the first stopper', async () => {
  const [client, server] = duplexPair();
  const [second, otherServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(otherServer, request);
    const order: string[] = [];
    const first = readFrames(client).next().then(() => order.push('first'));
    const later = readFrames(second).next().then((frame) => {
      order.push('second');
      return frame.value;
    });
    await stop.finish(fail(invalid('drain failed')));
    await Promise.all([first, later]);
    expect(order).toEqual(['first', 'second']);
    expect(server.destroyed).toBe(true);                       // the first stopper's connection is closed first
    expect(await later).toMatchObject({ payload: { ok: false } });
  } finally {
    for (const socket of [client, server, second, otherServer]) socket.destroy();
  }
});

test('every stop a connection sends while another stop is under way is answered', async () => {
  const [client, server] = duplexPair();
  const [second, otherServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(otherServer, { ...request, id: 'one' });
    await stop.request(otherServer, { ...request, id: 'two' });
    const frames = readFrames(second);
    await stop.finish(ok(undefined));
    const ids = [(await frames.next()).value, (await frames.next()).value].map((frame) => frame?.id);
    expect(ids).toEqual(['one', 'two']);
  } finally {
    for (const socket of [client, server, second, otherServer]) socket.destroy();
  }
});

test('a waiting stop that cannot be answered is kept in the host error output', async () => {
  const [client, server] = duplexPair();
  const [, brokenServer] = duplexPair();
  const [later, laterServer] = duplexPair();
  const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(brokenServer, request);
    await stop.request(laterServer, { ...request, id: 'later' });
    brokenServer.write = ((_chunk: unknown, callback: (error: Error) => void) => {
      const cause = Object.assign(new Error('pipe closed\n原文'), { provider: 'north', model: 'fixture-model' });
      callback(new Error('transport refused write', { cause }));
      return false;
    }) as never;
    await stop.finish(ok(undefined));
    const diagnostic = 'north (fixture-model): transport refused write: pipe closed\n原文';
    expect(written.mock.calls.join('')).toContain(diagnostic);
    expect((await readFrames(later).next()).value).toMatchObject({
      id: 'later', payload: { ok: true, value: 'alreadyStopping' },
    });
  } finally {
    written.mockRestore();
    for (const socket of [client, server, brokenServer, later, laterServer]) socket.destroy();
  }
});

test('a first stopper whose answer cannot be written does not keep a waiting stop from its answer', async () => {
  const [client, server] = duplexPair();
  const [second, otherServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(otherServer, request);
    server.write = ((_chunk: unknown, callback: (error: Error) => void) => {
      callback(new Error('pipe closed'));
      return false;
    }) as never;
    const answer = readFrames(second).next();
    await expect(stop.finish(ok(undefined))).rejects.toThrow('pipe closed');
    expect((await answer).value).toMatchObject({ payload: { ok: true, value: 'alreadyStopping' } });
  } finally {
    for (const socket of [client, server, second, otherServer]) socket.destroy();
  }
});

test('a second stop sent on the first stopper\'s own connection is answered before it closes', async () => {
  const [client, server] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  try {
    const frames = readFrames(client);
    await stop.request(server, request);
    expect((await frames.next()).value).toMatchObject({ id: 'stop', payload: null });
    await stop.request(server, { ...request, id: 'again' });
    await stop.finish(ok(undefined));
    const ids = [(await frames.next()).value, (await frames.next()).value].map((frame) => frame?.id);
    expect(ids).toEqual(['stop', 'again']);
  } finally {
    for (const socket of [client, server]) socket.destroy();
  }
});
