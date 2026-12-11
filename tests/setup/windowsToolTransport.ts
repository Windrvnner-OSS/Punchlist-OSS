import { beforeAll, vi } from 'vitest';
import type * as ChildOwner from '../processChild';
import { viteNetUse } from './viteNetUse';

let owner: typeof ChildOwner;

if (process.platform === 'win32') {
  // Load after collection so each test file can install mocks for the owner and Office modules.
  beforeAll(async () => {
    owner = await import('../processChild');
    // The in-process built connector cannot see Vitest mocks.
    Reflect.set(globalThis, Symbol.for('punchlist.windowsToolTransport'), {
      execFile: owner.forwardOwnedExecFile,
      execFileSync: owner.forwardOwnedExecFileSync,
      viteNetUse: viteNetUse(owner.forwardOwnedExecFile),
    });
  });
}

vi.mock('../../src/backend/toolProcess', (original) => process.platform !== 'win32' ? original() : {
  execFile: (...args: Parameters<typeof owner.forwardOwnedExecFile>) => owner.forwardOwnedExecFile(...args),
  execFileSync: (...args: Parameters<typeof owner.forwardOwnedExecFileSync>) => owner.forwardOwnedExecFileSync(...args),
});
