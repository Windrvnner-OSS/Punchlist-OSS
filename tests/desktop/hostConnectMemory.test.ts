// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { connectOrStart } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import * as localSocket from '../../src/host/localSocket';
import { readFrames } from '../../src/host/socketFrames';

test('a quiet in-memory connection reports busy and is closed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'punchlist-connect-memory-'));
  const [peer, remote] = duplexPair();
  const connect = vi.spyOn(localSocket, 'connectLocal').mockResolvedValue(peer);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const install = resolveInstall({ appData: home, env: {} });
    const places = vi.fn(() => { throw new Error('preflight ran'); });
    const result = connectOrStart({ ...install, places }, 'desktop');
    expect((await readFrames(remote).next()).value).toMatchObject({ kind: 'hello' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
      ok: false, error: { kind: 'rejected', reason: 'busy' },
    });
    expect(peer.destroyed).toBe(true);
    expect(places).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    connect.mockRestore();
    peer.destroy();
    remote.destroy();
    await rm(home, { recursive: true, force: true });
  }
});
