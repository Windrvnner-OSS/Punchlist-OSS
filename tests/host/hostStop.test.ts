// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { connectLocal } from '../../src/host/localSocket';
import { installIdentity, ownershipEndpoint } from '../../src/host/ownership';
import { receivePublicHello } from '../../src/host/publicHello';
import { readPublicHostKey } from '../../src/host/publicHostKey';
import { readFrames, writeFrame } from '../../src/host/socketFrames';
import {
  beginEdit, buildFixture, cleanFixture, fixture, fixtureConnector, output, processHost,
  processTimeout, readDurable, seed,
  registerLifecycleHostCleanup,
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
    async sendStop(id: string) {
      await writeFrame(socket, { kind: 'request', id, method: 'host.stop', payload: null });
    },
    async finished(id = 'stop', value?: 'alreadyStopping') {
      const frame = (await frames.next()).value;
      expect(frame).toMatchObject({ kind: 'response', id, payload: { ok: true } });
      if (value) expect(frame?.payload).toEqual({ ok: true, value });
    },
    close: () => socket.destroy(),
  };
}

test('a socket stop acknowledges before draining and completes only after saving an admitted edit', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  const socket = await stopSocket(options);
  const second = await stopSocket(options);
  let late: Awaited<ReturnType<typeof stopSocket>> | undefined;
  try {
    await beginEdit(host, input, 'hold');
    await socket.acknowledge();
    expect(await host.control.next('stop registered')).toBe('stop');
    expect((await readDurable(options, input.questionId)).text).toBe('Original');

    await second.sendStop('second');
    expect(await host.control.next('stop registered')).toBe('second');
    const answered: string[] = [];
    const secondStop = second.finished('second', 'alreadyStopping').then(() => answered.push('second'));
    late = await stopSocket(options);
    await late.sendStop('late');
    expect(await host.control.next('stop registered')).toBe('late');
    const lateStop = late.finished('late', 'alreadyStopping').then(() => answered.push('late'));
    expect(answered).toEqual([]);
    expect((await readDurable(options, input.questionId)).text).toBe('Original');

    host.control.send('release');
    expect(await host.ipc.next('edit')).toMatchObject({ ok: true });
    await socket.finished();
    await Promise.all([secondStop, lateStop]);
    expect(answered.sort()).toEqual(['late', 'second']);
    expect(await host.hostExit).toMatchObject({ code: 0, signal: null });
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
  } finally {
    socket.close();
    second.close();
    late?.close();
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

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
