import { vi } from 'vitest';

vi.mock('../../src/backend/officeProcess', async (original) => {
  const office = await original<typeof import('../../src/backend/officeProcess')>();
  return {
    ...office,
    async run(file: string, args: string[], timeout: number) {
      return office.run(file, args, timeout, await ownedOfficeTransport());
    },
  };
});

type OfficeTransport = import('../../src/backend/officeProcess').OfficeTransport;
let shared: Promise<OfficeTransport> | undefined;
export const ownedOfficeTransport = () => shared ??= makeTransport();

async function makeTransport(): Promise<OfficeTransport> {
  const { forwardOwnedSpawn, signalOwnedChild } = await import('../processChild');
  const { captureOwnedGroup } = await import('../processChildGuardGroup');
  const groups = new WeakMap<object, () => Error | null>();
  const transport: OfficeTransport = {
    spawn(file, args, options) {
      const child = forwardOwnedSpawn(file, args, options, 'exit');
      const stop = captureOwnedGroup(child);
      if (stop) groups.set(child, stop);
      return child;
    },
    spawnTaskkill: (file, args, options) => forwardOwnedSpawn(file, args, options),
    stopGroup(child) {
      const stop = groups.get(child);
      return stop ? stop() : new Error('No owned LibreOffice process group');
    },
    stopHandle: (child) => signalOwnedChild(child, 'SIGKILL'),
  };
  return transport;
}

vi.mock('../../src/backend/libreOfficeProfile', async (original) => {
  const profile = await original<typeof import('../../src/backend/libreOfficeProfile')>();
  const { pathToFileURL } = await import('node:url');
  const { expected } = await import('../../src/domain/errors');
  const { processStartTime, holdsProcess } = await import('../../src/backend/processIdentity');
  const { signalOwnedPid } = await import('../processChild');
  function withOwnedKill(options: import('../../src/backend/libreOfficeProfile').EndOptions = {}) {
    return {
      kill(pid: number, folder: string) {
        const url = pathToFileURL(folder).href;
        const start = processStartTime(pid);
        if (profile.processesUsing(url).includes(pid) && holdsProcess(pid, start)) {
          try {
            signalOwnedPid(pid, 'SIGKILL');
          } catch (error) {
            expected(error, 'ESRCH');
          }
        }
      },
      ...options,
    };
  }
  return {
    ...profile,
    endLeftovers: (folder: string, options?: Parameters<typeof withOwnedKill>[0]) =>
      profile.endLeftovers(folder, withOwnedKill(options)),
    holdFolder: (folder: string, sharedPath?: string, options?: Parameters<typeof withOwnedKill>[0]) =>
      profile.holdFolder(folder, sharedPath, withOwnedKill(options)),
  };
});
