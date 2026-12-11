import type { ToolCallback, ToolExecFile } from '../../src/backend/toolProcess';

export const viteNetUse = (run: ToolExecFile) =>
  (options: { windowsHide: boolean }, done: ToolCallback) =>
    run('net.exe', ['use'], options, done);
