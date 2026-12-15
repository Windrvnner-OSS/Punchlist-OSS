// A fresh team for the proof: one PC signed in, its folder set, and a deal over a small data room, all by commands.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { pdf, put } from '../../e2e/kit';
import { profile, proofWait, type Run } from './program';

export type Pc = ReturnType<typeof profile>;
type Json = Run & { body: { ok: boolean; data: any; error?: { code: string; message: string } } };

/** The data of a command that did what was asked, or a failure that shows the command's own words. */
export function done(result: Json) {
  expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
  const bodyOk = result.body.ok;
  expect(bodyOk).toBe(true);
  return result.body.data;
}

export function writeDataRoom(root: string) {
  const vdr = path.join(root, 'vdr');
  put(vdr, '01 Finance/Credit Agreement.pdf', pdf('credit agreement lock-up 1.25x', 3));
  put(vdr, '01 Finance/Term sheet (signed).pdf', pdf('term sheet lock-up 1.30x signed', 2));
  put(vdr, '09 Misc/Lunch menu.pdf', pdf('lunch menu'));
  return vdr;
}

/**
 * Sign in, set the folder, make the deal and wait for its folders to be read. The deal declines the automatic
 * follow-up so the tests that follow can run each step themselves and count its calls (#1739).
 */
export async function startTeam(pc: Pc, root: string, vdr: string, files = 3, dealName = 'Proseware') {
  const shared = path.join(root, 'shared');
  mkdirSync(shared, { recursive: true });
  const login = await pc.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  done(await pc.json('team', '--folder', shared));
  const folders = JSON.stringify([{ path: vdr }]);
  done(await pc.json('add', 'deals', '--name', dealName, '--auto-run=false', '--folders', folders));
  return vi.waitFor(async () => {
    const status = done(await pc.json('status', '--deal', '1'));
    expect(status.deal?.stage, 'deal folders to finish indexing').toBe('ready');
    expect(status.indexing?.files, 'number of indexed files').toBe(files);
    return status;
  }, proofWait('the data room folders to be read'));
}

/** Run a big action as a script does: it waits for approval (exit 3 and a receipt), then `--approve` finishes it. */
export async function approved(pc: Pc, ...argv: string[]) {
  const waiting = await pc.json(...argv);
  expect(waiting.code, waiting.stdout + waiting.stderr).toBe(3);
  const { receipt, affected } = waiting.body.data;
  const finished = await pc.json('--approve', receipt);
  return { affected, data: done(finished) };
}

/** Pages read together: each page is a process of the built program, so a long list is read a batch at a time. */
const pagesTogether = 8;

export async function readPageRange(
  pc: Pc, from: number, to: number, rowsOf: (data: any) => any[], ...argv: string[]
) {
  const rows: any[] = [];
  for (let start = from; start <= to; start += pagesTogether) {
    const numbers = Array.from({ length: Math.min(pagesTogether, to - start + 1) }, (_, at) => start + at);
    const pages = await Promise.all(numbers.map(async (page) => done(await pc.json(...argv, '--page', String(page)))));
    for (const data of pages) rows.push(...rowsOf(data));
  }
  return rows;
}

/** Every page of a paged read in order, and the page count the first page reported. */
export async function allPages(pc: Pc, rowsOf: (data: any) => any[], ...argv: string[]) {
  const first = done(await pc.json(...argv, '--page', '1'));
  const rest = await readPageRange(pc, 2, first.pages, rowsOf, ...argv);
  return { rows: [...rowsOf(first), ...rest], pages: first.pages as number };
}
