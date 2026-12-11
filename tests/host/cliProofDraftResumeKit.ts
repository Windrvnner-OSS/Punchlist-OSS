import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout, waitedTestTimeout } from '../deadlines';
import { holdsUnder } from './cliProofStopKit';

export const QUESTIONS = 2000;
// Draft All has four workers. Each holds its next request once the first drafts finish.
export const WORKERS = 4;
type Program = Awaited<ReturnType<typeof buildProofProgram>>;
export type DraftRow = { id: string; text: string; draft?: { status: string } };

export function stopProof(name: string, pageSize?: number) {
  let program: Program;
  let root: string;
  beforeAll(async () => {
    program = await buildProofProgram('tests/cli/proof/standInHold.ts', pageSize);
    root = mkdtempSync(path.resolve(`out/cli-proof-${name}-`));
  }, processTimeout * 3);
  afterAll(async () => {
    await stopHostsUnder(root);
    rmSync(program.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }, waitedTestTimeout);
  return {
    get program() {
      return program;
    },
    get root() {
      return root;
    },
  };
}

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

export async function startCheckedTeam(pc: Pc, root: string) {
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));
}

type DraftTeamOptions = { trace?: string; checklist?: boolean };

export async function startDraftTeam(program: Program, root: string, { trace, checklist }: DraftTeamOptions) {
  const gates = holdsUnder(root);
  const env = { ...gates.env, ...(trace ? { PUNCHLIST_PROOF_DRAFT_SUBMISSIONS: trace } : {}) };
  const client = profile(program.file, path.join(root, 'pc'), env);
  if (checklist) await startCheckedTeam(client, root);
  else await startTeam(client, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, QUESTIONS);
  const preview = done(await client.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(client, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  return { client, file, gates, env };
}

export async function draftRows(client: Pc): Promise<DraftRow[]> {
  return (await allPages(client, (data) => data.items, 'questions', '--deal', '1')).rows;
}

export const idsWithStatus = (rows: DraftRow[], ...statuses: string[]) =>
  rows.filter(({ draft }) => draft && statuses.includes(draft.status)).map(({ id }) => id);

export const finishedIds = (rows: DraftRow[]) => idsWithStatus(rows, 'found', 'none');
