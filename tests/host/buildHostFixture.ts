import { build, type Plugin } from 'vite';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';

const ownedConnectorTools: Plugin = {
  name: 'owned-connector-tools',
  transform(_source, id) {
    if (!id.endsWith('/src/backend/toolProcess.ts')) return;
    return `
      import { execFile as nativeExecFile, execFileSync as nativeExecFileSync } from 'node:child_process';
      const transport = globalThis[Symbol.for('punchlist.windowsToolTransport')];
      export const execFile = transport?.execFile ?? nativeExecFile;
      export const execFileSync = transport?.execFileSync ?? nativeExecFileSync;
    `;
  },
};

export async function buildHostFixture(outDir: string, plugins: Plugin[]) {
  await buildHost(outDir, { plugins });
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    plugins: [...plugins, ownedConnectorTools],
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      ssr: 'src/host/connect.ts',
      rollupOptions: { output: { entryFileNames: 'connect.mjs' } },
    },
  });
}
