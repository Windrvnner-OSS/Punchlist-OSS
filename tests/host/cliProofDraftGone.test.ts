// @vitest-environment node
// A deleted draft is warned about on stderr by the built program, by commands alone (#1801).
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  FIRST_REVISION, FIRST_REVISION_BYTES, READ_REVISIONS, SECOND_REVISION, SECOND_REVISION_BYTES,
} from '../cli/proof/documentScenario';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { done, startTeam, writeDataRoom } from '../cli/proof/team';
import { put } from '../e2e/kit';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-gone-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

test('a draft deleted from the data room is named on stderr, with exit 0 and the field in JSON', async () => {
  const pc = profile(program.file, path.join(root, 'pc'));
  const vdr = writeDataRoom(root);
  put(vdr, `02 Drafts/${FIRST_REVISION}`, FIRST_REVISION_BYTES);
  put(vdr, `02 Drafts/${SECOND_REVISION}`, SECOND_REVISION_BYTES);
  await startTeam(pc, root, vdr, 5);
  done(await pc.json('scan', 'docs', '--deal', '1'));
  const docs = done(await pc.json('docs', '--deal', '1')).items as { doc: string; docId: string }[];
  const first = docs.find(({ doc }) => doc === FIRST_REVISION)!;
  done(await pc.json('ask', '--message', READ_REVISIONS, '--deal', '1'));
  const read = async () => done(await pc.json('families', '--document', first.docId, '--deal', '1')).families[0];
  await until('both revisions to settle', read, (row) => row?.drafts.length === 2);
  rmSync(path.join(vdr, '02 Drafts', SECOND_REVISION));
  done(await pc.json('scan', 'docs', '--deal', '1'));
  const shown = await pc.run(['families', '--document', first.docId, '--deal', '1']);
  expect(shown.code).toBe(0);
  expect(shown.stderr).toContain(`Warning: "${SECOND_REVISION}" is no longer in the room`);
  const listed = (await read()).drafts.map((draft: { notice?: string }) => draft.notice);
  expect(listed.some((text: string | undefined) => text?.includes(SECOND_REVISION))).toBe(true);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
