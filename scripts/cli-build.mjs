// Builds the `punchlist` program into dist-cli/: the runner (punchlist.mjs) and the host it starts (host.mjs).
// Both are ES modules for Node 22; npm dependencies stay outside the bundles and ship in node_modules, as in
// scripts/desktop-build.mjs.
import { builtinModules } from 'node:module';
import { existsSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { buildMeaningWorker } from './meaning-worker-build.mjs';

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
 * A test build has no model files unless it says so: with meaning search on and no models, document ranking fails
 * (src/backend/meaningRanking.ts). The shipped build keeps the control file's setting. The tests that prove meaning
 * search pass `meaning: true`.
 */
const meaningOff = {
  name: 'meaning-off',
  /** @param {string} source @param {string} id */
  transform(source, id) {
    if (!id.endsWith('/src/control.ts')) return;
    const anchor = 'meaningSearch: flag(true,';
    if (!source.includes(anchor)) throw new Error('control.ts no longer declares meaningSearch as expected');
    return source.replace(anchor, 'meaningSearch: flag(false,');
  },
};

/**
 * A test build's host answers model asks from a scripted module instead of the empty stand-in (#1739). The module
 * exports `standInScript`; the shipped build never has one.
 * @param {string} script
 */
const scriptedStandIn = (script) => ({
  name: 'scripted-stand-in',
  enforce: 'pre',
  /** @param {string} source @param {string} id */
  transform(source, id) {
    if (!id.endsWith('/src/host/hostModel.ts')) return;
    const anchor = "new StandInService(() => '', '')";
    if (!source.includes(anchor)) throw new Error('hostModel.ts no longer builds the stand-in as expected');
    const use = `import { standInScript } from ${JSON.stringify(script)};\n`;
    return use + source.replace(anchor, "new StandInService(standInScript, '')");
  },
});

/**
 * Decision (#1739): the shipped program's host talks to the configured model service. Only its build sets this;
 * tests pass `realModel: false` and every other build keeps the stand-in (src/host/hostModel.ts).
 * @param {string} outDir
 * @param {{ realModel?: boolean, standIn?: string, meaning?: boolean }} options
 */
export async function buildCli(outDir = 'dist-cli', { realModel = true, standIn, meaning = realModel } = {}) {
  if (standIn && realModel) throw new Error('a stand-in script is only for the test build (realModel: false)');
  const plugins = [outsideAccessOn, ...(meaning ? [] : [meaningOff]), ...(standIn ? [scriptedStandIn(standIn)] : [])];
  const common = { configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins };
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
  await buildMeaningWorker(outDir, external);
  // The meaning models go beside the program, as the installer puts them in resources/meaning-models.
  const models = resolve('vendor/meaning-models');
  if (existsSync(resolve(models, 'medium'))) symlinkSync(models, resolve(outDir, 'meaning-models'), 'dir');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildCli(process.argv[2]);
  console.log('dist-cli/punchlist.mjs and host.mjs built');
}
