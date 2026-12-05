// A fresh team for the proof: one PC signed in, its folder set, and a deal over a small data room, all by commands.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { pdf, put } from '../../e2e/kit';
import { profile, until, type Run } from './program';

export type Pc = ReturnType<typeof profile>;
type Json = Run & { body: { ok: boolean; data: any; error?: { code: string; message: string } } };

/** The data of a command that did what was asked, or a failure that shows the command's own words. */
export function done(result: Json) {
  expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
  expect(result.body.ok).toBe(true);
  return result.body.data;
}

export function writeDataRoom(root: string) {
  const vdr = path.join(root, 'vdr');
  put(vdr, '01 Finance/Credit Agreement.pdf', pdf('credit agreement lock-up 1.25x', 3));
  put(vdr, '01 Finance/Term sheet (signed).pdf', pdf('term sheet lock-up 1.30x signed', 2));
  put(vdr, '09 Misc/Lunch menu.pdf', pdf('lunch menu'));
  return vdr;
}

/** Sign in, set the folder, make the deal and wait for its folders to be read. */
export async function startTeam(pc: Pc, root: string, vdr: string, dealName = 'Proseware') {
  const shared = path.join(root, 'shared');
  mkdirSync(shared, { recursive: true });
  const login = await pc.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  done(await pc.json('team', '--folder', shared));
  done(await pc.json('add', 'deals', '--name', dealName, '--folders', JSON.stringify([{ path: vdr }])));
  const ready = await until('the folders to be read', () => pc.json('status', '--deal', '1'),
    (r) => r.body?.data?.deal?.stage === 'ready' && r.body.data.indexing?.files === 3);
  return done(ready);
}
