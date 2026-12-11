import { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import type { ToolExecFile } from '../../src/backend/toolProcess';
import { viteNetUse } from '../setup/viteNetUse';

const require = createRequire(import.meta.url);
const { adaptViteNetUse } = require('../setup/viteNetUsePreload.cjs') as {
  adaptViteNetUse(source: string): string;
};

it('routes only Vite’s probe to a direct launch and delivers the original callback results', async () => {
  const launchError = Object.assign(new Error('net failed'), { code: 2, cmd: 'net.exe use' });
  const child = new ChildProcess();
  const done = vi.fn();
  const launch = vi.fn<ToolExecFile>((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(launchError, 'mapped drives', 'net diagnostics'));
    return child;
  });
  const key = Symbol.for('punchlist.windowsToolTransport');
  const exec = vi.fn();
  const source = `
    exec("other command", { windowsHide: true }, done);
    exec("net use", { windowsHide: true }, (error, stdout) => {
      done(error, stdout);
    });
  `;
  const context = { exec, done };
  Reflect.set(context, key, { viteNetUse: viteNetUse(launch) });
  expect(runInNewContext(adaptViteNetUse(source), context)).toBe(child);
  expect(launch.mock.calls[0].slice(0, 3)).toEqual(['net.exe', ['use'], { windowsHide: true }]);
  expect(exec).toHaveBeenCalledExactlyOnceWith('other command', { windowsHide: true }, done);
  await Promise.resolve();
  expect(done).toHaveBeenCalledExactlyOnceWith(launchError, 'mapped drives');
});

it('still recognizes the installed dependency’s probe', () => {
  const vite = pathToFileURL(require.resolve('vite'));
  const chunk = readFileSync(new URL('./chunks/node.js', vite), 'utf8');
  expect(adaptViteNetUse(chunk)).toContain("Symbol.for('punchlist.windowsToolTransport')");
});
