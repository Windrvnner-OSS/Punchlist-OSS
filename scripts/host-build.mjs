import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import manifest from '../package.json' with { type: 'json' };

/**
 * @param {string} outDir
 * @param {{ define?: Record<string, string>, plugins?: import('vite').PluginOption,
 *   sourcemap?: boolean, external?: (string | RegExp)[] }} options
 */
export async function buildHost(outDir, { define = {}, plugins = [], sourcemap = false, external } = {}) {
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    define: { ...define, __APP_VERSION__: JSON.stringify(manifest.version) },
    plugins,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      minify: false,
      sourcemap,
      ssr: 'src/host/main.ts',
      rollupOptions: { external, output: { format: 'es', entryFileNames: 'host.mjs' } },
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildHost('out/host-test');
}
