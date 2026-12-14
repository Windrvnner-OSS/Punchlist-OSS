import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import manifest from '../package.json' with { type: 'json' };

/**
 * #1958: Writes `host.build` beside the host: one hash of every module's source as the build saw it last, so two builds
 * that differ in any source differ here, even where the bundle drops the difference (a comment).
 * @returns {import('vite').Plugin}
 */
function hostBuildIdFile() {
  /** @type {Map<string, string>} */
  const modules = new Map();
  return {
    name: 'host-build-id',
    enforce: 'post',
    transform(code, id) {
      modules.set(id, createHash('sha256').update(code).digest('hex'));
      return null;
    },
    generateBundle() {
      const all = createHash('sha256');
      for (const hash of [...modules.values()].sort()) all.update(hash);
      this.emitFile({ type: 'asset', fileName: 'host.build', source: all.digest('hex') });
    },
  };
}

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
    plugins: [plugins, hostBuildIdFile()],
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
