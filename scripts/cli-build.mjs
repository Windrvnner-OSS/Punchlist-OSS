// Builds the Node 22 runner, host and local meaning worker into dist-cli/. Dependencies stay in node_modules.
import { chmodSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import manifest from '../package.json' with { type: 'json' };
import { bundleMeaningModels } from './bundle-meaning-models.mjs';
import { buildHost } from './host-build.mjs';

const external = [
  /^node:/, ...builtinModules, 'jsonrepair', 'ulid', 'zod', /^pdfjs-dist/, /^@anthropic-ai\/sdk/,
  '@huggingface/transformers', 'onnxruntime-node', 'jose',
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
    // the replacement stays on its line, so the existing map still holds (`map: null` says so)
    return { code: source.replace(anchor, 'outsideAccess = flag(true'), map: null };
  },
};

/** Scale proofs check thousands of items: one agent run takes many together, not four, to keep the run short. */
function withCheckBatch(code, size) {
  const batch = /(checkBatch: count\()4\b/;
  if (!batch.test(code)) throw new Error('control.ts no longer declares checkBatch as expected');
  return code.replace(batch, (_match, prefix) => prefix + String(size));
}


/** @param {string} script @param {string} source @param {string} id */
export function stopProofObservation(script, source, id) {
  const watcher = new RegExp("noted\\(error, 'looking at the rounds'\\); /\\* looked at again next time \\*/ }\\r?\\n"
    + "    finally \\{ looking = false;", 'g');
  const sites = [
    {
      file: '/src/host/main.ts', anchor: 'return async ({ id, method, payload, bytes }: CatalogFrame) => {',
      observer: 'observeProofDisconnect',
      append: 'if (method === "catalog.dispatch") observeProofDisconnect(payload, peer.signal);',
    },
    {
      file: '/src/app/actions/lookForNewDocuments.ts', anchor: 'const look = freshenOutcome(store, input.dealId, { byCommand: true, declined: input.autoRun === false });',
      observer: 'observeProofScanJoined', append: 'observeProofScanJoined();',
    },
    {
      file: '/src/backend/localChanges.ts', anchor: 'this.local.write(sidecar, JSON.stringify(values));',
      observer: 'observeProofPending', append: 'observeProofPending(sidecar, values);',
    },
    {
      file: '/src/backend/callLog.ts', anchor: 'const queuedAt = performance.now();',
      observer: 'observeProofCallAdmission',
      append: 'observeProofCallAdmission(callContext(operation).step);',
    },
    {
      file: '/src/backend/ai.ts', anchor: watcher,
      observer: 'observeProofWatch', append: 'observeProofWatch();',
    },
  ];
  const site = sites.find(({ file }) => id.endsWith(file));
  if (!site) return;
  const { file, anchor, observer, append } = site;
  let matches = 0;
  const code = source.replaceAll(anchor, (matched) => {
    matches++;
    return `${matched} ${append}`;
  });
  if (matches !== 1) throw new Error(`Expected one proof observation point in ${file}`);
  const use = `import { ${observer} } from ${JSON.stringify(script)};\n`;
  return { code: use + code, map: null };
}
/**
 * A test build's host answers model asks from a scripted module instead of the empty stand-in (#1739). The module
 * exports `standInScript` and may observe lifecycle boundaries. The shipped build never imports it.
 * @param {string} script
 * @param {boolean} observeStopProof
 * @param {number | undefined} proofPageSize
 * @param {number | undefined} proofCheckBatch
 */
const scriptedStandIn = (script, observeStopProof, proofPageSize, proofCheckBatch) => ({
  name: 'scripted-stand-in',
  enforce: 'pre',
  /** @param {string} source @param {string} id */
  transform(source, id) {
    // The scripted proofs have no local model files. Use the word index without changing shipped search (#1823).
    if (id.endsWith('/src/control.ts')) {
      const anchor = 'meaningSearch: flag(true';
      if (!source.includes(anchor)) throw new Error('control.ts no longer declares meaningSearch as expected');
      const code = source.replace(anchor, 'meaningSearch: flag(false');
      const batched = proofCheckBatch === undefined ? code : withCheckBatch(code, proofCheckBatch);
      if (proofPageSize === undefined) return { code: batched, map: null };
      // Scale proofs assert on whole lists, not page boundaries. Avoid starting a CLI per 25 rows.
      const page = /(searchPage: count\(\s*)25\b/;
      if (!page.test(batched)) throw new Error('control.ts no longer declares searchPage as expected');
      return { code: batched.replace(page, (_match, prefix) => prefix + String(proofPageSize)), map: null };
    }
    if (observeStopProof) {
      const observation = stopProofObservation(script, source, id);
      if (observation) return observation;
    }
    if (!id.endsWith('/src/host/hostModel.ts')) return;
    const anchor = "new StandInService(() => '', '')";
    if (!source.includes(anchor)) throw new Error('hostModel.ts no longer builds the stand-in as expected');
    const use = `import { standInScript } from ${JSON.stringify(script)};\n`;
    // test builds only: the added import line shifts this one file by a line
    return { code: use + source.replace(anchor, "new StandInService(standInScript, '')"), map: null };
  },
});

/**
 * Decision (#1739): the shipped program's host talks to the configured model service. Only its build sets this;
 * tests pass `realModel: false` and every other build keeps the stand-in (src/host/hostModel.ts).
 * @param {string} outDir
 * The meaning search models are bundled only when `models` is given: `npm run cli:build` passes it, so no test build
 * downloads them.
 * @param {{ realModel?: boolean, standIn?: string, observeStopProof?: boolean, proofPageSize?: number,
 *   proofCheckBatch?: number, models?: Parameters<typeof bundleMeaningModels>[1] }} options
 */
export async function buildCli(
  outDir = 'dist-cli',
  { realModel = true, standIn, observeStopProof = false, models, proofPageSize, proofCheckBatch } = {},
) {
  if (standIn && realModel) throw new Error('a stand-in script is only for the test build (realModel: false)');
  const plugins = [outsideAccessOn, ...(standIn
    ? [scriptedStandIn(standIn, observeStopProof, proofPageSize, proofCheckBatch)] : [])];
  const define = { __REAL_MODEL__: String(realModel) };
  const common = { configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins };
  const entry = (ssr, file, emptyOutDir, banner) => build({
    ...common,
    define: { ...define, __APP_VERSION__: JSON.stringify(manifest.version) },
    build: {
      outDir, emptyOutDir, target: 'node22', minify: false, sourcemap: true, ssr,
      rollupOptions: { external, output: { format: 'es', entryFileNames: file, banner } },
    },
  });
  // The shebang lets the `punchlist` command that package.json `bin` links run this file directly.
  await entry('src/cli/bin.ts', 'punchlist.mjs', true, '#!/usr/bin/env node');
  // The first entry empties the folder, so a rebuild drops the mode npm set on the linked file. Restore it.
  chmodSync(resolve(outDir, 'punchlist.mjs'), 0o755);
  await buildHost(outDir, { define, plugins, sourcemap: true, external });
  await entry('src/host/meaningWorkerEntry.ts', 'meaning-worker.mjs', false);
  // After the last entry: the first one empties the folder.
  if (models) await bundleMeaningModels(outDir, models);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildCli(process.argv[2], { models: {} });
  console.log('Built punchlist.mjs, host.mjs, meaning-worker.mjs and the meaning-models folder.');
}
