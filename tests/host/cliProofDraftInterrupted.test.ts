// @vitest-environment node
// The proof (#2009), Draft All interrupted: the person closes the command's terminal while its workers hold their
// next draft. The finished drafts are kept, the deal is free, and the next Draft All drafts only the rest.
import { expect, test } from 'vitest';
import { approved } from '../cli/proof/team';
import {
  draftRows, idsWithStatus, QUESTIONS, startDraftTeam, stopProof, WORKERS,
} from './cliProofDraftResumeKit';
import { killCli, noFailures, startCli } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

const fixture = stopProof('draft-interrupted', QUESTIONS);

test.skipIf(!hasHostOffice)(
  'an interrupted Draft All keeps the drafts it finished, and the next one drafts only the rest', async () => {
    const { program, root } = fixture;
    const { client, gates, env } = await startDraftTeam(program, root, { checklist: true });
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
    const found = idsWithStatus(await draftRows(client), 'found');
    // the deal is free: the next Draft All runs, and drafts every question without a found response (#2009)
    const rest = await approved(client, 'draft', 'all', '--deal', '1');
    const redrafted = rest.data.map((entry: { questionId: string }) => entry.questionId);
    expect(redrafted).toHaveLength(QUESTIONS - found.length);
    expect(redrafted.filter((id: string) => found.includes(id))).toEqual([]);
    expect(idsWithStatus(await draftRows(client), 'found', 'none')).toHaveLength(QUESTIONS);
    await noFailures(client);
  }, processTimeout * 8);
