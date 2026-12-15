// The kit for the work-splitting tests (docs/architecture.md, Checks, and how PCs share them): two PCs on the real backend, each with its own
// copy of the data room and its own sync folder, a link between the sync folders that stands in for OneDrive (and can
// be paused, each way), a stand-in model that is slow enough for the PCs to overlap, and short times for liveness.
import { chained } from '../../src/domain/errors';
import { PAIR_BLOCK } from './pairBlocks';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, put, pdf, pcApp, until, untilIndexed, StandInService, type PcApp } from './kit';
import { CreateDeal } from '../../src/app/commands/deals';
import { startIndexing } from '../../src/app/indexing';
import {
  isAgentAsk,
  agentWalks,
  isAffectsAsk,
  isVerifyAsk,
  isHearAsk,
  itemsIn,
  nth,
} from '../backend/reviewKit';
import { ordinaryDocumentReply } from '../backend/documentReplies';
import { quotedPage } from '../backend/citedReplyKit';
import type { Timing, nodeAi } from '../../src/backend/ai';
import { view, type RLine } from '../../src/backend/rounds';
import { signedOut } from '../../src/backend/signInToken';
import { noted } from '../../src/ports/errorNotes';

/** short times, so that a PC that stops is seen to have gone within a second */
export const FAST: Partial<Timing> = { lapse: 900, renew: 200, watch: 40, retryFirst: 40, retryMax: 200, giveUp: 400, retryEvery: 150 };
export const roots: string[] = [];

type SyncFile = (file: string, direction: 'ab' | 'ba') => boolean;

/** A shared file may still be in flight when the sync loop tries to copy it. */
function copyNewer(from: string, to: string, allowed: (file: string) => boolean, rel = '') {
  for (const entry of fs.readdirSync(path.join(from, rel), { withFileTypes: true })) {
    const file = path.join(rel, entry.name);
    const dst = path.join(to, file);
    if (entry.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      copyNewer(from, to, allowed, file);
      continue;
    }
    if (entry.name.endsWith('.tmp') || !allowed(file)) continue;
    try {
      const bytes = fs.readFileSync(path.join(from, file));
      const have = fs.existsSync(dst) ? fs.statSync(dst).size : -1;
      if (bytes.length <= have) continue;
      fs.writeFileSync(dst + '.sync', bytes);
      fs.renameSync(dst + '.sync', dst);
    } catch (error) {
      noted(error, 'copying a shared test file');
    }
  }
}

/** OneDrive between two sync folders: each gets the other's files unless paused or held by the test. */
export function link(a: string, b: string, every = 20, syncFile?: SyncFile) {
  const on = { ab: true, ba: true };
  const one = (from: string, to: string) => {
    const direction = from === a ? 'ab' : 'ba';
    copyNewer(from, to, (file) => syncFile?.(file, direction) !== false);
  };
  const timer = setInterval(() => { if (on.ab) one(a, b); if (on.ba) one(b, a); }, every);
  return { pause(way: 'ab' | 'ba' | 'both') { if (way !== 'ba') on.ab = false; if (way !== 'ab') on.ba = false; }, resume() { on.ab = true; on.ba = true; }, stop() { clearInterval(timer); }, now() { one(a, b); one(b, a); } };
}

/**
 * A PC's clock that does not count a stall. Time moves with the real clock, except that a pause longer than `step`
 * between two readings counts as `step`: a machine that is starved of CPU for longer than a lapse has not slept, and
 * the app takes a PC that was silent that long for one that slept, and drops the batch it had in flight (#1230).
 */
export function stallFreeClock(step = 100) {
  let last = Date.now();
  let now = last;
  return () => {
    const real = Date.now();
    now += Math.min(real - last, step);
    last = real;
    return now;
  };
}

/** what a PC's failure log holds: why it dropped work, among what it carried on from (empty when nothing was kept) */
export function keptFailures(pc: PcApp): string {
  const file = path.join(pc.dirs.local, 'failures.1.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

export const ITEM = (i: number) => ({ id: `c${i}`, text: `Clause ${i} of the finance documents is in order` });
export const numOf = (text: string) => +(/Clause (\d+)/.exec(text)?.[1] ?? 0);

type ModelCall = { model: string; prompt: string; system?: string };

export interface Script {
  /** milliseconds each model call takes */
  delay?: number;
  /**
   * items the documents raise a finding on: the check agent flags them as findings in a look (#1553), and the
   * standard model, which settles what the agent flagged, gives the finding
   */
  finding?: (n: number, model: string) => boolean;
  /** items the check agent flags as findings, whatever the standard model then says of them (#1553) */
  flagged?: (n: number) => boolean;
  /** items left unsettled: the reply on them cannot be used */
  weak?: (n: number, model: string) => boolean;
  /** the fast model's look disagrees on these (it says more is needed) */
  doubt?: (n: number) => boolean;
  /** whether a finding stands, by model */
  stands?: (title: string, model: string) => boolean | null;
  /** throw as a service that cannot be reached */
  down?: () => boolean;
  /** throw as a call that has waited for sign-in as long as it may (nobody is signed in to the model service) */
  signedOut?: () => boolean;
  /** a call waits on this before it answers */
  hold?: (call: ModelCall) => Promise<void> | undefined;
  /** Gate entry to the hold callback, independently of whether the reply will be held. */
  beforeHold?: (call: ModelCall) => Promise<void> | undefined;
}
/** a stand-in model for one PC, with the script its replies follow (which can be changed during a test) */
export function model(script: Script = {}) {
  const s = { script };
  // the check agent flags the items the script raises a finding on, as it is now, not as the script is at first (#1553)
  const agent = agentWalks((item) => {
    const n = numOf(item.text);
    return s.script.finding?.(n, 'fast') || s.script.flagged?.(n) ? 'finding' : undefined;
  });
  const svc = new StandInService(async (c) => {
    const sc = s.script;
    await new Promise((resolve) => setTimeout(resolve, sc.delay ?? 15));
    const beforeHold = sc.beforeHold?.(c);
    if (beforeHold) await beforeHold;
    const held = sc.hold?.(c);
    if (held) await held;
    if (sc.down?.()) throw Object.assign(new Error('ECONNREFUSED'), { code: 'unreachable' });
    if (sc.signedOut?.()) throw signedOut();
    const ref = (n: number) => nth(c, n);
    const document = ordinaryDocumentReply(c.prompt, ['finance'], 'A finance document.');
    if (document) return JSON.stringify(document);
    if (isAgentAsk(c as any)) return JSON.stringify(agent(c as any));
    if (isAffectsAsk(c as any) || isHearAsk(c as any)) return JSON.stringify({ affected: [] });
    if (isVerifyAsk(c as any)) { const title = /Title: (.*)/.exec(c.prompt)?.[1] ?? ''; const st = sc.stands ? sc.stands(title, c.model) : true; return st === null ? 'no idea' : JSON.stringify({ stands: st }); }
    const items = itemsIn(c as any);
    if (items.length) return JSON.stringify({ items: items.map((it) => { const n = numOf(it.text);
      if (sc.weak?.(n, c.model)) return { id: it.tag, result: 'nonsense' };
      if (c.model === 'fast' && sc.doubt?.(n)) return { id: it.tag, result: 'more', need: 'another report' };
      if (sc.finding?.(n, c.model)) return {
        id: it.tag,
        result: 'finding',
        title: `Clause ${n} differs between the documents`,
        workstream: 'Legal',
        body: [[{ sentence: 'One says this.', cites: [1] }, { sentence: 'The other says that.', cites: [2] }]],
        next: 'Ask.',
        // The PDF fixture adds its page label to the text on each page.
        sources: [quotedPage(ref(1), 1, 'page 1'), quotedPage(ref(1), 2, 'page 2')],
      };
      return c.prompt.includes('Add "where"') ? { id: it.tag, result: 'ok', where: [{ doc: ref(1), page: 1, quote: 'in order' }] } : { id: it.tag, result: 'ok' }; }) });
    return JSON.stringify({ text: [[{ sentence: 'ok', absent: true }]], sources: [] });
  });
  return Object.assign(svc, { set(next: Script) { s.script = next; } });
}
export type Model = ReturnType<typeof model>;
/** the items each call to a model checked, by model: [model, item numbers] */
export const checks = (svc: StandInService) => svc.calls.filter((c) => itemsIn(c as any).length).map((c) => [c.model, itemsIn(c as any).map((it) => numOf(it.text))] as [string, number[]]);
/**
 * the calls the fast check agent made, a turn each (#1553): every item of a first pass or a quick check starts with
 * the agent's look, so these are what a PC does while the pass is under way, before the standard model settles any
 */
export const turns = (svc: StandInService) => svc.calls.filter((c) => isAgentAsk(c as any));
/** the item numbers each block the fast check agent started on lists, in the order the PC asked (#1553) */
export const looked = (svc: StandInService) => turns(svc).filter((c) => /This is turn 1 of/.test(c.prompt))
  .map((c) => [...c.prompt.split('\n\n')[1].matchAll(/^BEGIN DOCUMENT TEXT \S+\n(.*)$/gm)].map((m) => numOf(m[1])));
export const verifies = (svc: StandInService) => svc.calls.filter((c) => isVerifyAsk(c as any)).map((c) => [c.model, /Title: (.*)/.exec(c.prompt)?.[1] ?? ''] as [string, string]);

export interface Pair {
  A: PcApp;
  B: PcApp;
  dealId: string;
  sync: { A: string; B: string };
  net: ReturnType<typeof link>;
  svcA: Model;
  svcB: Model;
  list: { on: boolean; items: { id: string; text: string }[] };
  touch: { A: boolean; B: boolean };
  root: string;
  /** ends the work both PCs started, then the link; resolves before the case removes the folders */
  close(): Promise<void>;
}
interface PairOptions {
  items?: number;
  list?: { id: string; text: string }[];
  room?: (dir: string) => void;
  serviceA?: PcApp['service'];
  serviceB?: PcApp['service'];
  batch?: number;
  /** the person signed in at each PC, as whoami gives it */
  users?: [string, string];
  /** the office waits for the laptop to join the round so their checks overlap */
  meet?: boolean;
  scriptA?: Script;
  scriptB?: Script;
  timing?: Partial<Timing>;
  syncFile?: SyncFile;
  nowA?: () => number;
  nowB?: () => number;
  clockA?: () => string;
  clockB?: () => string;
  one?: boolean;
}

function pairFolders(root: string, room?: PairOptions['room']) {
  const sync = { A: path.join(root, 'sync-A'), B: path.join(root, 'sync-B') };
  for (const dir of Object.values(sync)) fs.mkdirSync(dir, { recursive: true });
  const vdrA = path.join(root, 'vdr-A');
  const vdrB = path.join(root, 'vdr-B');
  for (const dir of [vdrA, vdrB]) {
    if (room) room(dir);
    else {
      put(dir, 'Credit agreement.pdf', pdf('Credit agreement: the finance documents in full', 2));
      put(dir, 'Term sheet.pdf', pdf('Term sheet: the finance documents in summary', 2));
    }
  }
  return { sync, vdrA, vdrB };
}

async function indexPair(A: PcApp, B: PcApp, dealId: string, net: Pair['net'], one?: boolean) {
  await until('the laptop to see the deal', async () => {
    await B.backend.repo.sync!();
    await B.store.boot();
    return !!B.store.get().deals[dealId];
  });
  await indexPc(A, dealId, 'the office to index');
  net.now();
  if (!one) await indexPc(B, dealId, 'the laptop to index');
  await A.backend.idle();
  await B.backend.idle();
  net.now();
  const docsIn = (A.backend.docs as any).records(dealId).length;
  await until('both PCs to have the same documents', () =>
    docsIn >= 2 && (B.backend.docs as any).records(dealId).length === docsIn);
}

async function indexPc(pc: PcApp, dealId: string, what: string) {
  await startIndexing(pc.store, dealId, pc.store.get().deals[dealId].folders);
  await untilIndexed(pc, dealId, undefined, what);
}

function waitForLaptop(svc: Model, script: Script | undefined, syncDir: string, dealId: string, laptopId: string) {
  const met = () => {
    const lines = logOf(syncDir, dealId);
    return lines.some((line) =>
      line.member?.pc === laptopId && lines.some((entry) => entry.plan?.id === line.member!.round));
  };
  // Every item starts at its look, before any call of the standard model (#1553).
  const checking = (call: { model: string; prompt: string }) =>
    itemsIn(call as any).length > 0 || isAgentAsk(call as any);
  const joined = () => until('the laptop to join the round', met, 30000);
  svc.set({ ...script, hold: (call) => script?.hold?.(call) ?? (checking(call) && !met() ? joined() : undefined) });
}

/**
 * Two PCs on one deal, each with its own copy of the data room, indexed; the checklist is held back while they index,
 * so no round starts until a test starts one.
 */
export async function pair(o: PairOptions = {}): Promise<Pair> {
  const root = tmp();
  roots.push(root);
  const { sync, vdrA, vdrB } = pairFolders(root, o.room);
  const list = { on: false, items: o.list ?? Array.from({ length: o.items ?? 40 }, (_, i) => ITEM(i + 1)) };
  const checklist = () => ({ broad: list.on ? list.items : [], product: [], sector: [] });
  const touch = { A: true, B: true };
  const svcA = model(o.scriptA);
  const svcB = model(o.scriptB);
  const net = link(sync.A, sync.B, undefined, o.syncFile);
  let office: PcApp | undefined;
  let laptop: PcApp | undefined;
  const close = async () => {
    // End the work before the case removes the folders (#870).
    try {
      await Promise.all([office?.backend.close(), laptop?.backend.close()]);
      await Promise.all([office?.backend.idle(), laptop?.backend.idle()]);
    } finally {
      net.stop();
    }
  };
  try {
    // two PCs share blocks of PAIR_BLOCK items (pairBlocks.ts); a lone PC keeps the kit's default
    const common = { batch: o.batch ?? (o.one ? undefined : PAIR_BLOCK), checklist, timing: { ...FAST, ...o.timing } };
    const A = await pcApp(root, 'Office', {
      ...common, service: o.serviceA ?? svcA, user: o.users?.[0] ?? 'adoe',
      shared: sync.A, inTouch: () => touch.A, now: o.nowA, clock: o.clockA,
    });
    office = A;
    const result = await A.store.dispatch(CreateDeal, {
      name: 'Wingtip', folders: [{ path: vdrA, label: 'Data room', files: 0, size: '' }],
    });
    if (!result.ok) throw chained(result.error.message, result.error);
    const dealId = Object.keys(A.store.get().deals)[0];
    const laptopLocal = path.join(root, 'local-Laptop');
    fs.mkdirSync(laptopLocal, { recursive: true });
    fs.writeFileSync(path.join(laptopLocal, 'folders.json'), JSON.stringify({ [dealId]: { [vdrA]: vdrB } }));
    net.now();
    const B = await pcApp(root, 'Laptop', {
      ...common, service: o.serviceB ?? svcB, user: o.users?.[1] ?? 'sroe',
      shared: sync.B, inTouch: () => touch.B, now: o.nowB, clock: o.clockB,
    });
    laptop = B;
    await indexPair(A, B, dealId, net, o.one);
    if (o.meet) waitForLaptop(svcA, o.scriptA, sync.A, dealId, B.backend.installId);
    svcA.calls.length = 0;
    svcB.calls.length = 0;
    list.on = true;
    return { A, B, dealId, sync, net, svcA, svcB, list, touch, root, close };
  } catch (error) {
    await Promise.allSettled([close()]);
    throw error;
  }
}

/** every check-log line on the deal, as a PC's sync folder has them */
export function logOf(dir: string, dealId: string): (RLine & Record<string, any>)[] {
  const out: (RLine & Record<string, any>)[] = [];
  for (const f of fs.readdirSync(dir))
    if (f.startsWith('checks-') && f.includes(dealId))
      for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try {
          out.push(JSON.parse(l));
        } catch (error) {
          noted(error, 'a failure this test lets happen'); /* cut short */
        }
      }
  return out.sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
}
export const roundsOf = (dir: string, dealId: string) => view(logOf(dir, dealId)).rounds;
/** the lines both PCs have written for the deal: a wait that watches it restarts while either PC makes progress */
export const linesWritten = (p: Pair) => logOf(p.sync.A, p.dealId).length + logOf(p.sync.B, p.dealId).length;
/** whether two sync folders hold the same lines of a deal's check log, whichever file each line is in */
export function sameLog(dirA: string, dirB: string, dealId: string): boolean {
  const lines = (dir: string) => logOf(dir, dealId).map((line) => JSON.stringify(line)).sort();
  return JSON.stringify(lines(dirA)) === JSON.stringify(lines(dirB));
}
/** wait until every round on the deal has ended, as both PCs see it */
export async function allEnded(p: Pair, ms = 20000) {
  const everyRoundEnded = () => {
    p.net.now();
    const a = [...roundsOf(p.sync.A, p.dealId).values()];
    const b = [...roundsOf(p.sync.B, p.dealId).values()];
    return a.length > 0 && a.every((r) => r.end) && b.length === a.length && b.every((r) => r.end);
  };
  await until('every round to end', everyRoundEnded, ms, () => linesWritten(p));
  await p.A.backend.idle(); await p.B.backend.idle();
}
/**
 * Every round has ended and what each PC shows can be compared: both hold the same check log, and each has pulled the
 * other's record changes. Rows and findings are read from a PC's own copy, so a line the sync has not yet carried
 * across would make two PCs differ, whatever the app does.
 */
export async function allEndedAndSynced(p: Pair, ms = 20000) {
  await allEnded(p, ms);
  const agree = () => {
    p.net.now();
    return sameLog(p.sync.A, p.sync.B, p.dealId);
  };
  await until('both PCs to hold the same check log', agree, ms, () => linesWritten(p));
  for (const peer of [p.A, p.B]) {
    const synced = await peer.backend.repo.sync!();
    if (!synced.ok) throw chained(synced.error.message, synced.error);
  }
}
/** a PC's checks, with the entries the app does not call itself (the first pass, settled, close) */
export const aiOf = (P: PcApp) => P.backend.ai as unknown as ReturnType<typeof nodeAi>;
export { until, fs, path };
/** the checklist rows a PC shows, as `id:result[:finding]`, sorted */
export async function rowsOf(P: PcApp, dealId: string) {
  const r = await P.backend.ai.checklist!(dealId);
  if (!r.ok) throw chained(r.error.message, r.error);
  return r.value.map((row) => `${row.id}:${row.result}${row.findingId ? `:${row.findingId}` : ''}`).sort();
}
