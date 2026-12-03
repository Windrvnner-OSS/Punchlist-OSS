import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

/** @param {string} outDir @param {import('vite').Plugin[]} plugins */
export async function buildHost(outDir, plugins = []) {
  await build({
    configFile: false,
    envFile: false,
    logLevel: 'warn',
    publicDir: false,
    plugins,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      minify: false,
      ssr: 'src/host/main.ts',
      rollupOptions: { output: { entryFileNames: 'host.mjs' } },
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildHost('out/host-test');
}
