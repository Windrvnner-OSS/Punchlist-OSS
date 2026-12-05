// Builds the `punchlist` program into dist-cli/: the runner (punchlist.mjs) and the host it starts (host.mjs).
// Both are ES modules for Node 22; npm dependencies stay outside the bundles and ship in node_modules, as in
// scripts/desktop-build.mjs.
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const external = [
  /^node:/, ...builtinModules, 'jsonrepair', 'ulid', 'zod', /^pdfjs-dist/, /^@anthropic-ai\/sdk/, 'onnxruntime-node',
];

/**
 * @param {string} outDir
 * @param {import('vite').Plugin[]} plugins extra plugins, which the tests use to build a variant
 */
export async function buildCli(outDir = 'dist-cli', plugins = []) {
  const common = { configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins };
  const entry = (ssr, file, emptyOutDir) => build({
    ...common,
    build: {
      outDir, emptyOutDir, target: 'node22', minify: false, sourcemap: true, ssr,
      rollupOptions: { external, output: { format: 'es', entryFileNames: file } },
    },
  });
  await entry('src/cli/bin.ts', 'punchlist.mjs', true);
  await entry('src/host/main.ts', 'host.mjs', false);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildCli(process.argv[2]);
  console.log('dist-cli/punchlist.mjs and host.mjs built');
}
