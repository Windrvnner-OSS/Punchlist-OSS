import { performance } from 'node:perf_hooks';
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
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
  writeFileSync(`${root}/publishing`, sidecar);
  renameSync(`${root}/publishing`, `${root}/published`);
  // Keep the writer quiescent until the external proof releases it. The deadline is the backstop.
  const deadline = performance.now() + processTimeout;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(`${root}/release`)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('The proof did not release the pending append');
    Atomics.wait(pause, 0, 0, Math.min(10, remaining));
  }
  writeFileSync(`${root}/continued`, '');
}

export function observeProofWatch() {
  const file = process.env.PUNCHLIST_PROOF_CHECK_WATCH;
  if (file) appendFileSync(file, 'checked\n');
}

export function observeProofCallAdmission(step: string) {
  const file = process.env.PUNCHLIST_PROOF_CALL_ADMISSION;
  if (file) appendFileSync(file, `${step}\n`);
}
