import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

export async function buildSocketFixture(outDir) {
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    ssr: { noExternal: ['zod'] },
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      minify: false,
      ssr: 'tests/host/localSocketProcess.mjs',
      rollupOptions: { output: { entryFileNames: 'localSocketProcess.mjs' } },
    },
  });
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildSocketFixture('out/socket-test');
}
