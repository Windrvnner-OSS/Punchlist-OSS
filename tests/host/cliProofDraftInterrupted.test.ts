// @vitest-environment node
// The proof (#2009), Draft All interrupted: the person closes the command's terminal while its workers hold their
// next draft. The finished drafts are kept, the deal is free, and the next Draft All drafts only the rest.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { done, type Pc } from '../cli/proof/team';
import {
  draftRows, idsWithStatus, QUESTIONS, startDraftTeam, stopProof, WORKERS,
} from './cliProofDraftResumeKit';
import { proveFinishedOnDisk, provePendingPublication, receiptSnapshot } from './cliProofResumeDisk';
import { killCli, noFailures, startCli } from './cliProofStopKit';
import { processDeadlines } from '../setup/processDeadlines';
import { draftProofTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';

const fixture = stopProof('draft-interrupted', QUESTIONS, { observeStopProof: true });

async function resumeDrafts(pc: Pc, barrier: string) {
  const before = await receiptSnapshot(pc.home);
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code, waiting.stdout + waiting.stderr).toBe(3);
  writeFileSync(path.join(barrier, 'armed'), '');
  const observe = provePendingPublication(pc.home, barrier, before);
  const resume = pc.json('--approve', waiting.body.data.receipt);
  const [disk, result] = await Promise.allSettled([
    observe.finally(() => writeFileSync(path.join(barrier, 'release'), '')),
    resume,
  ]);
  if (disk.status === 'rejected' && result.status === 'rejected') {
    throw new AggregateError([disk.reason, result.reason], 'The resumed CLI batch and its disk proof both failed');
  }
  if (disk.status === 'rejected') throw disk.reason;
  if (result.status === 'rejected') throw result.reason;
  expect(existsSync(path.join(barrier, 'continued'))).toBe(true);
  return done(result.value);
}

test.skipIf(!hasHostOffice)(
  'an interrupted Draft All keeps the drafts it finished, and the next one drafts only the rest', async () => {
    const { program, root } = fixture;
    const barrier = path.join(root, 'resume-proof');
    mkdirSync(barrier);
    const { client, gates, env } = await startDraftTeam(program, root, {
      checklist: true, observe: { PUNCHLIST_PROOF_PENDING: barrier },
    });
    const finished = 37;
    gates.hold('DRAFT', finished);
    const waiting = await client.json('draft', 'all', '--deal', '1');
    expect(waiting.code).toBe(3);
    const first = startCli(client, program.file, env, '--approve', waiting.body.data.receipt);
    // every worker holds its next draft, so the first drafts have all finished
    await gates.held('DRAFT', WORKERS);
    await killCli(first);
    await gates.ended('DRAFT', WORKERS);
    gates.release('DRAFT');
    // a draft ends with a response found or none in the documents; the ones in flight ended, not failed as a service's
    expect(idsWithStatus(await draftRows(client), 'found', 'none')).toHaveLength(finished);
    expect(idsWithStatus(await draftRows(client), 'failed')).toHaveLength(WORKERS);
    const rows = await draftRows(client);
    const found = new Set(idsWithStatus(rows, 'found'));
    // the deal is free: the next Draft All runs, and drafts every question without a found response (#2009)
    const rest = await resumeDrafts(client, barrier);
    const redrafted = rest.map((entry: { questionId: string }) => entry.questionId);
    expect(redrafted.sort()).toEqual(rows.map(({ id }) => id).filter((id) => !found.has(id)).sort());
    expect(idsWithStatus(await draftRows(client), 'found', 'none')).toHaveLength(QUESTIONS);
    await noFailures(client);
    expect(done(await client.json('stop', 'host'))).toEqual({ host: 'stopped' });
    await proveFinishedOnDisk(client.home, new Set(rows.map(({ id }) => id)));
    expect(idsWithStatus(await draftRows(client), 'found', 'none').sort()).toEqual(rows.map(({ id }) => id).sort());
    await noFailures(client);
    expect(done(await client.json('stop', 'host'))).toEqual({ host: 'stopped' });
  }, draftProofTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
