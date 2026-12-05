// Builds the meaning search worker (meaning-worker.mjs and its runtime chunks) into an output folder. The desktop app
// and the `punchlist` program both start it from beside their own bundles (src/desktop/meaningWorkerClient.ts).
import { build } from 'vite';

// Transformers.js checks for an image library at import time. The worker only accepts text (#1823).
const textOnlyImages = {
  name: 'meaning-text-only',
  enforce: 'pre',
  resolveId: (id) => id === 'sharp' ? '\0meaning-text-only' : undefined,
  load: (id) => id === '\0meaning-text-only'
    ? 'export default () => { throw new Error("Meaning search accepts text only."); };'
    : undefined,
};

/**
 * @param {string} outDir where the worker goes; nothing else in it is removed
 * @param {Array<string | RegExp>} external the npm packages left outside the bundle
 * @param {Record<string, unknown>} [common] vite options shared with the caller's other bundles
 */
export async function buildMeaningWorker(outDir, external, common = {}) {
  await build({
    configFile: false, envDir: false, logLevel: 'warn', publicDir: false, ...common,
    plugins: [textOnlyImages],
    ssr: { noExternal: ['@huggingface/transformers', 'sharp'] },
    build: {
      outDir, emptyOutDir: false, target: 'node22', minify: false, sourcemap: true,
      ssr: 'src/desktop/meaningWorkerEntry.ts',
      rollupOptions: {
        external,
        output: { format: 'es', entryFileNames: 'meaning-worker.mjs', chunkFileNames: 'meaning-runtime-[hash].mjs' },
      },
    },
  });
}
