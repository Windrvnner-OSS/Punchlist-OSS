// The end-to-end kit: the app's store on the real backend, put together by `composeBackend` (the same function the
// Windows shell uses), on real folders: a data room of real files, one sync folder per PC, and a carry step that stands in
// for OneDrive between them. Only the model is a stand-in (or Claude, when a key is set: see live.test.ts).
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { control } from '../../src/control';
import { createGate } from '../../src/backend/modelGate';
import { composeBackend, type Backend } from '../../src/backend/compose';
import { StandInService, type ModelService } from '../../src/backend/service';
import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import { MemoryLocal } from '../adapters/local';
import { ulidIds } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { startIndexing } from '../../src/app/indexing';
import { chooseAutoRun } from '../../src/app/autoRun';
import type { Checklist, Timing } from '../../src/backend/ai';
import type { RetryOptions } from '../../src/backend/retry';

export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dil-e2e-'));
export function put(dir: string, rel: string, bytes: Uint8Array | string) { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, bytes); }

/** a real, small PDF whose pages each say `text`, or each say their own text from a list */
export function pdf(text: string | string[], pages = 1): Uint8Array {
  // one text on every page, or (a list) each page's own text, so a document can end on an execution page
  const texts = Array.isArray(text) ? text : Array.from({ length: pages }, () => text); pages = texts.length;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`];
  // the text is set in lines short enough to stay on the page, so the whole of it can be read
  const linesOf = (t: string) => { const lines: string[] = []; for (const w of t.split(' ')) { const last = lines[lines.length - 1]; if (last !== undefined && (last + ' ' + w).length <= 70) lines[lines.length - 1] = last + ' ' + w; else lines.push(w); } return lines; };
  for (let i = 0; i < pages; i++) { const body = [...linesOf(texts[i]), `page ${i + 1}`].map((l, k) => `${k === 0 ? '72 720 Td' : '0 -16 Td'} (${l}) Tj`).join(' '); const stream = `BT /F1 12 Tf ${body} ET`; objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`); }
  let out = '%PDF-1.4\n'; const at: number[] = []; objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length; out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** OneDrive between two PCs: each one's sync folder gets what the other has written that it lacks (the longer copy of a file wins, as an append-only file grows) */
export function carry(a: string, b: string) {
  for (const [from, to] of [[a, b], [b, a]]) {
    const walk = (rel: string) => { for (const e of fs.readdirSync(path.join(from, rel), { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) { fs.mkdirSync(path.join(to, r), { recursive: true }); walk(r); continue; } const src = fs.readFileSync(path.join(from, r)); const dst = path.join(to, r); const have = fs.existsSync(dst) ? fs.readFileSync(dst) : null; if (!have || src.length > have.length) fs.writeFileSync(dst, src); } };
    walk('');
  }
}

export interface PcApp { backend: Backend; store: Store; service: ModelService; dirs: { shared: string; local: string; work: string } }
/** one PC: its own local and work folders, its copy of the sync folder, the real backend, and the app's store on it */
export async function pcApp(root: string, name: string, o: {
  service: ModelService; checklist?: () => Checklist; user?: string;
  /** one sync folder for several PCs: OneDrive with no delay */
  shared?: string;
  timing?: Partial<Timing>; inTouch?: () => boolean; now?: () => number; clock?: () => string; batch?: number;
  /** how long a changed folder must stay the same before it is read; the product's 2 s unless set */
  settleMs?: number;
  retrySleep?: RetryOptions['sleep'];
}): Promise<PcApp> {
  const dirs = { shared: o.shared ?? path.join(root, `sync-${name}`), local: path.join(root, `local-${name}`), work: path.join(root, `work-${name}`) };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const backend = composeBackend({
    retry: { sleep: o.retrySleep ?? (async () => {}) },
    sharedPath: dirs.shared, localPath: dirs.local, workPath: dirs.work, label: name,
    user: () => o.user ?? name, service: o.service, checklist: o.checklist ? () => o.checklist!() : undefined,
    // each PC has a gate of its own: a run a test leaves unanswered must not hold a place for the next test's PCs
    tuning: { width: 4, batch: o.batch ?? 10, gate: createGate({ max: () => control.limits.modelAtOnce }) },
    timing: o.timing, inTouch: o.inTouch, now: o.now, clock: o.clock,
    settleMs: o.settleMs,
  });
  // These scripted services do not answer key-information reads. Hosted lookup tests use that service explicitly.
  // The Store shares this object, so a test that wraps `backend.ai.checkAll` is seen by the Store.
  Object.assign(backend.ai, { keyInformation: undefined });
  const store = new Store({
    repo: backend.repo, ai: backend.ai, docs: backend.docs, session: backend.session,
    fs: {}, sheets: csvCodec, local: new MemoryLocal(),
    clock: { now: () => new Date().toISOString() }, ids: ulidIds,
  });
  await store.boot();
  return { backend, store, service: o.service, dirs };
}

/** Wait for something on a PC. When supplied, a change in progress restarts the wait window. */
export async function until(
  what: string, ok: () => boolean | Promise<boolean>, ms = 20000, progress?: () => number,
) {
  let end = Date.now() + ms;
  let previous: number | undefined;
  while (true) {
    const current = progress?.();
    const now = Date.now();
    if (current !== previous) {
      end = now + ms;
      previous = current;
    }
    if (now >= end) break;
    if (await ok()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/**
 * Wait until the deal's indexing run has ended. In these tests a run that stopped early (the data room stopped
 * answering) is never started again, so it fails with its reason instead of waiting out the window; the app's own
 * folder watcher would look again. A failed poll fails with its error. A stop must show on two looks in a row: `poll`
 * reads the live job, then awaits the deal's folders, so a new run registered during that await can leave one look
 * showing a stop that the next look does not.
 */
export async function untilIndexed(pc: PcApp, dealId: string, ms?: number, what = 'indexing to finish') {
  let stoppedLooks = 0;
  await until(what, async () => {
    const progress = await pc.backend.docs.poll(dealId);
    if (!progress.ok) throw chained('Indexing progress could not be read', progress.error);
    stoppedLooks = progress.value.stopped ? stoppedLooks + 1 : 0;
    if (stoppedLooks >= 2) throw new Error(`the indexing run stopped: ${progress.value.why ?? 'no reason given'}`);
    return progress.value.done;
  }, ms);
}

/**
 * Create a deal with one data-room folder on this PC and index it, as the New deal dialog does, then run its
 * first pass; resolves when that has ended.
 */
export async function newDeal(pc: PcApp, name: string, vdr: string, indexingTimeout?: number) {
  const r = await pc.store.dispatch(CreateDeal, { name, folders: [{ path: vdr, label: 'Data room', files: 0, size: '' }] });
  if (!r.ok) throw chained(r.error.message, r.error);
  const id = Object.values(pc.store.get().deals).find((d) => d.name === `Project ${name}` || d.name === name)!.id;
  // These tests drive the lookups and checks themselves, so the follow-up after indexing is declined (#1739).
  chooseAutoRun(pc.store, id, false);
  await startIndexing(pc.store, id, pc.store.get().deals[id].folders);
  await untilIndexed(pc, id, indexingTimeout);
  // The deal's first pass is not started by indexing here; the tests that need the deal's first pass run it here, as a person's command would.
  await until('the deal to be ready', () => pc.store.get().deals[id].stage === 'ready');
  await (pc.backend.ai as typeof pc.backend.ai & { firstPass(dealId: string): Promise<unknown> }).firstPass(id);
  await pc.backend.idle();
  return id;
}

export { StandInService };
