import { expect, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { signalOwnedChild } from '../processChild';
import type { Plugin } from 'vite';
import { normalizeFixtureSource } from './fixtureSource';

export function hostConnectFixturePlugin(outside: boolean): Plugin {
  return {
    name: 'test-host',
    enforce: 'pre',
    transform(source, id) {
      if (outside && id.endsWith('/src/control.ts')) {
        expect(source.match(/outsideAccess = flag\(false/g)).toHaveLength(1);
        expect(source.match(/hostHello: time\(5 \* SECOND/g)).toHaveLength(1);
        const enabled = source.replace('outsideAccess = flag(false', 'outsideAccess = flag(true');
        // The Windows client also runs the built-in key protection process within the deadline.
        return process.platform === 'win32' ? enabled
          : enabled.replace('hostHello: time(5 * SECOND', 'hostHello: time(1 * SECOND');
      }
      if (id.endsWith('/src/host/main.ts')) {
        source = normalizeFixtureSource(source);
        const receive = 'return async ({ id, method, payload, bytes }: CatalogFrame) => {';
        const anchors = [
          'const { value: host, owner }', 'await startOwned(install, async () => {',
          'const setup = hostSetup({ place: host.place, signin });',
          receive, 'process.send?.(local,',
        ];
        for (const anchor of anchors) expect(source.split(anchor), `Expected one fixture anchor: ${anchor}`)
          .toHaveLength(2);
        return source.replace(anchors[0], `
          let failSetup = false;
          if (process.env.PUNCHLIST_TEST_RACE) {
            const release = new Promise((resolve) => process.once('message', resolve));
            process.send('before ownership');
            await release;
          }
          const { value: host, owner }
        `).replace('await startOwned(install, async () => {', `
          await startOwned(install, async () => {
          if (process.env.PUNCHLIST_TEST_BARRIER) {
            const release = new Promise((resolve) => process.once('message', resolve));
            process.send('held');
            failSetup = await release === 'fail setup';
          }
        `).replace('const setup = hostSetup({ place: host.place, signin });', `
          process.send('opened');
          if (failSetup) throw new Error('Post-ownership setup failed');
          const setup = hostSetup({ place: host.place, signin });
        `)
          .replace(receive, `${receive}
            if (process.env.PUNCHLIST_TEST_DROP && method === 'catalog.dispatch') {
              process.send('request held');
              return;
            }
          `).replace('process.send?.(local,', `process.send?.(
            process.env.PUNCHLIST_TEST_BAD_BOOTSTRAP ? { ...local, version: local.version + 1 } : local,
          `);
      }
    },
  };
}

/** Route only the original fixture handles through this bundled connector's stop seam. */
export function ownConnectorStops(find: (pid: number) => ChildProcess | undefined) {
  const kill = process.kill;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const child = find(pid);
    if (child && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
      if (child.exitCode === null && child.signalCode === null) signalOwnedChild(child, signal);
      return true;
    }
    return kill(pid, signal);
  });
}
