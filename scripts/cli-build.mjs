// Builds the Node 22 runner, host and local meaning worker into dist-cli/. Dependencies stay in node_modules.
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import manifest from '../package.json' with { type: 'json' };

const external = [
  /^node:/, ...builtinModules, 'jsonrepair', 'ulid', 'zod', /^pdfjs-dist/, /^@anthropic-ai\/sdk/,
  '@huggingface/transformers', 'onnxruntime-node',
];

// The program is an outside client of the host, and the control file switches outside access on only at build time
// (default off). Building the program turns it on for this build.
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
    define: { __REAL_MODEL__: String(realModel), __APP_VERSION__: JSON.stringify(manifest.version) },
    build: {
      outDir, emptyOutDir, target: 'node22', minify: false, sourcemap: true, ssr,
      rollupOptions: { external, output: { format: 'es', entryFileNames: file } },
    },
  });
  await entry('src/cli/bin.ts', 'punchlist.mjs', true);
  await entry('src/host/main.ts', 'host.mjs', false);
  await entry('src/host/meaningWorkerEntry.ts', 'meaning-worker.mjs', false);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildCli(process.argv[2]);
  console.log('Built punchlist.mjs, host.mjs and meaning-worker.mjs.');
}
