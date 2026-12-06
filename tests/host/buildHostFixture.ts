import { build, type Plugin } from 'vite';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';

export async function buildHostFixture(outDir: string, plugins: Plugin[]) {
  await buildHost(outDir, { plugins });
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    plugins,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      ssr: 'src/host/connect.ts',
      rollupOptions: { output: { entryFileNames: 'connect.mjs' } },
    },
  });
}
