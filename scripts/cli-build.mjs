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

// The program is an outside client of the host, and the control file switches outside access on only at build time
// (default off, so the desktop app alone stays closed). Building the program turns it on for this build.
const outsideAccessOn = {
  name: 'outside-access-on',
  /** @param {string} source @param {string} id */
  transform(source, id) {
    if (!id.endsWith('/src/control.ts')) return;
    const anchor = 'outsideAccess = flag(false';
    if (!source.includes(anchor)) throw new Error('control.ts no longer declares outsideAccess as expected');
    return source.replace(anchor, 'outsideAccess = flag(true');
  },
};

/**
 * Decision (#1739): the shipped program's host talks to the configured model service. Only its build sets this;
 * tests pass `realModel: false` and every other build keeps the stand-in (src/host/hostModel.ts).
 * @param {string} outDir
 * @param {{ realModel?: boolean }} options
 */
export async function buildCli(outDir = 'dist-cli', { realModel = true } = {}) {
  const common = { configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins: [outsideAccessOn] };
  const entry = (ssr, file, emptyOutDir) => build({
    ...common,
    define: { __REAL_MODEL__: String(realModel) },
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
