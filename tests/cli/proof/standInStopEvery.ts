import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { processTimeout } from '../../deadlines';

export { standInScript } from './standInHold';

export function observeProofDisconnect(payload: unknown, signal: AbortSignal) {
  const file = process.env.PUNCHLIST_PROOF_PEER_LEFT;
  if (!file) return;
  const name = (payload as { name?: string } | null)?.name;
  if (name !== 'Chat' && name !== 'LookForNewDocuments') return;
  const acknowledged = () => appendFileSync(file, `${name}\n`);
  signal.addEventListener('abort', () => { setImmediate(acknowledged); }, { once: true });
}

export function observeProofScanJoined() {
  const file = process.env.PUNCHLIST_PROOF_PEER_LEFT;
  if (file) appendFileSync(file, 'LookForNewDocuments:joined\n');
}

// The proof build calls this after the real atomic snapshot write, before either log append or cleanup.
let publications = 0;
export function observeProofPending(sidecar: string, entries: unknown[]) {
  const root = process.env.PUNCHLIST_PROOF_PENDING;
  if (!root || !entries.length || !existsSync(`${root}/armed`)) return;
  // Let earlier requests in this batch publish their receipts before inspecting a later pending append.
  if (++publications !== 12) return;
  // The child watches for the parent's release while the writer is quiescent. No folder operations are substituted.
  const watch = `
    const fs = require('node:fs');
    const [root, sidecar] = process.argv.slice(1);
    const watcher = fs.watch(root, release);
    function release() { if (fs.existsSync(root + '/release')) watcher.close(); }
    fs.writeFileSync(root + '/publishing', sidecar);
    fs.renameSync(root + '/publishing', root + '/published');
    release();
  `;
  // The test owns the named wait and releases this watcher. Its timeout is only a backstop if the test dies.
  execFileSync(process.execPath, ['-e', watch, root, sidecar], {
    killSignal: 'SIGKILL', timeout: processTimeout, stdio: 'ignore',
  });
  writeFileSync(`${root}/continued`, '');
}

export function observeProofWatch() {
  const file = process.env.PUNCHLIST_PROOF_CHECK_WATCH;
  if (file) appendFileSync(file, 'checked\n');
}
