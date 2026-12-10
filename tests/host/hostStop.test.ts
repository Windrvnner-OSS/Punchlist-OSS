// @vitest-environment node
import { afterAll, beforeAll, expect, test } from 'vitest';
import { connectLocal } from '../../src/host/localSocket';
import { installIdentity, ownershipEndpoint } from '../../src/host/ownership';
import { receivePublicHello } from '../../src/host/publicHello';
import { readPublicHostKey } from '../../src/host/publicHostKey';
import { readFrames, writeFrame } from '../../src/host/socketFrames';
import {
  beginEdit, buildFixture, cleanFixture, fixture, fixtureConnector, output, processHost,
  processTimeout, readDurable, seed,
} from './hostLifecycleHarness';
import { resultValue } from '../../src/domain/result';

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture(), processTimeout);

async function stopSocket(options: ReturnType<typeof fixture>) {
  const socket = await connectLocal(await ownershipEndpoint(options.install));
  const frames = readFrames(socket);
  const installId = await installIdentity(options.install);
  await receivePublicHello(socket, frames, installId, () => readPublicHostKey(options.install, installId), true);
  return {
    async acknowledge() {
      await writeFrame(socket, { kind: 'request', id: 'stop', method: 'host.stop', payload: null });
      expect((await frames.next()).value).toEqual({ kind: 'response', id: 'stop', payload: null });
    },
    async answerOf(method: 'catalog.describe' | 'catalog.dispatch', id: string) {
      await writeFrame(socket, { kind: 'request', id, method, payload: null });
      return (await frames.next()).value;
    },
    async finished() {
      expect((await frames.next()).value).toMatchObject({
        kind: 'response', id: 'stop', payload: { ok: true },
      });
    },
    close: () => socket.destroy(),
  };
}

test('a socket stop acknowledges before draining and completes only after saving an admitted edit', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  const socket = await stopSocket(options);
  const connect = await fixtureConnector(output);
  const second = resultValue(await connect(options.install));
  try {
    await beginEdit(host, input, 'hold');
    await socket.acknowledge();
    expect((await readDurable(options, input.questionId)).text).toBe('Original');
    // a later stop waits for the same release as the first: it is answered only once the endpoint is free
    let secondAnswered = false;
    const secondStop = second.stop().then((result) => { secondAnswered = true; return result; });
    const late = resultValue(await connect(options.install));
    const lateStop = late.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(secondAnswered).toBe(false);
    host.control.send('release');
    expect(await host.ipc.next('edit')).toMatchObject({ ok: true });
    await socket.finished();
    expect(await secondStop).toEqual({ ok: true, value: 'alreadyStopping' });
    expect(await lateStop).toEqual({ ok: true, value: 'alreadyStopping' });
    await late.close();
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
  } finally {
    socket.close();
    await second.close();
    await host.close();
    options.clean();
  }
}, processTimeout);

test('a lifecycle connection is refused every request except host.stop', async () => {
  const options = fixture();
  const host = await processHost(options);
  const socket = await stopSocket(options);
  try {
    for (const method of ['catalog.describe', 'catalog.dispatch'] as const) {
      expect(await socket.answerOf(method, method)).toMatchObject({
        kind: 'response', id: method, payload: { ok: false, error: { message: expect.stringContaining('only stop') } },
      });
    }
  } finally {
    socket.close();
    await host.close();
    options.clean();
  }
}, processTimeout);

test('a stop saves a folder choice whose successful reply was still being sent', async () => {
  const options = fixture();
  const replacement = fixture();
  // A replacement folder must already hold Punchlist records (#1929).
  await seed(replacement);
  const host = await processHost(options);
  const socket = await stopSocket(options);
  const connect = await fixtureConnector(output);
  const caller = resultValue(await connect(options.install));
  try {
    await host.command('hold public');
    const changed = caller.catalog.dispatch({ name: 'TeamFolder', input: { folder: replacement.folder } });
    await host.control.next('public request');
    await socket.acknowledge();
    host.control.send('release public');
    expect(await changed).toMatchObject({ ok: true, value: { data: { path: replacement.folder } } });
    await socket.finished();
    expect(options.install.places().sharedPath).toBe(replacement.folder);
  } finally {
    socket.close();
    await caller.close();
    await host.close();
  }
}, processTimeout);
