'use strict';

const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

function adaptViteNetUse(source) {
  const probe = /\bexec\("net use", \{ windowsHide: true \}, \(error, stdout\) => \{/g;
  if ([...source.matchAll(probe)].length !== 1) throw new Error('Expected one Windows Vite network drive probe');
  const transport = "globalThis[Symbol.for('punchlist.windowsToolTransport')]";
  return source.replace(probe, `(${transport}?.viteNetUse ?? exec.bind(null, "net use"))(
    { windowsHide: true }, (error, stdout) => {`);
}

function install() {
  // Adapt just Vite's dependency module, before it can be cached. Do not patch the child_process export.
  const vite = pathToFileURL(require.resolve('vite'));
  const probeModule = new URL('./chunks/node.js', vite).href;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== probeModule) return result;
      const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
      return { ...result, source: adaptViteNetUse(source) };
    },
  });
}

module.exports = { adaptViteNetUse, install };
