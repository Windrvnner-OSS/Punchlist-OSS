// Installed before the CLI and its detached host import a vendor SDK.
const { appendFileSync, readFileSync } = require('node:fs');
const { register } = require('node:module');
const { basename, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const config = JSON.parse(readFileSync(process.env.PROVIDER_PROOF_CONFIG, 'utf8'));
const send = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol === 'data:') return send(request);
  if (!Object.hasOwn(config.origins, url.origin)) {
    appendFileSync(config.blocked, url.protocol + ':' + url.hostname + '\n');
    throw new Error('Unexpected provider origin');
  }
  const origin = config.origins[url.origin];
  const local = new URL(config.local);
  local.pathname = '/' + origin + url.pathname;
  local.search = url.search;
  return send(new Request(local, request), { redirect: 'error' });
};

if (process.argv[1] && basename(process.argv[1]) === 'host.mjs') {
  // Keep this synchronous so the handoff exists before the host can start or the CLI can return.
  const { processStartTime } = require(resolve(config.identityFile));
  const start = processStartTime(process.pid);
  if (!start) throw new Error('Cannot confirm the provider proof host start identity');
  appendFileSync(config.pids, JSON.stringify({ pid: process.pid, start }) + '\n');
}

register(pathToFileURL(join(__dirname, 'providerProofConfig.mjs')), { data: config });
