import { processTimeout } from '../deadlines';
// @vitest-environment node
// The proof (#1739), deal memory and the line edits a person makes from it.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { done, startTeam } from '../cli/proof/team';
import { pdf, put } from '../e2e/kit';

test('deal memory is written and party lines are added, edited and removed', async () => {
  const program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  const root = mkdtempSync(path.resolve('out/cli-proof-memory-'));
  const shared = path.join(root, 'shared');
  mkdirSync(shared);
  const pc = profile(program.file, path.join(root, 'pc'));
  try {
    const login = await pc.run(['login'], 'sk-proof\n');
    expect(login.code, login.stdout + login.stderr).toBe(0);
    done(await pc.json('team', '--folder', shared));
    const { id } = done(await pc.json('add', 'deals', '--name', 'Memory Proof', '--folders', '[]'));

    expect(done(await pc.json('look', 'up', '--deal', id))).toMatchObject({
      sent: 0, message: 'No documents to look up',
    });

    done(await pc.json('edit', 'memory', 'parties', '--text', '# Parties\n', '--deal', id));
    done(await pc.json('add', 'parties', '--role', 'Target', '--name', 'Proseware Holdings', '--deal', id));
    const read = done(await pc.json('memory', 'parties', '--deal', id));
    expect(read.memory).toEqual([{ topic: 'parties', text: '# Parties\n- Target: Proseware Holdings' }]);

    done(await pc.json('edit', 'parties', '2', '--role', 'Seller', '--name', 'Proseware Group', '--deal', id,
      '--base', String(read.rev)));
    const stale = await pc.json('remove', 'parties', '2', '--deal', id, '--base', String(read.rev));
    expect(stale.code).toBe(1);
    expect(stale.body.error).toMatchObject({ code: 'conflict', reason: 'changedElsewhere' });

    const current = done(await pc.json('memory', 'parties', '--deal', id));
    expect(current.memory).toEqual([{ topic: 'parties', text: '# Parties\n- Seller: Proseware Group' }]);
    const asked = await pc.json('remove', 'parties', '2', '--deal', id, '--base', String(current.rev));
    expect(asked.code).toBe(3);
    done(await pc.json('--approve', asked.body.data.receipt));
    expect(done(await pc.json('memory', 'parties', '--deal', id)).memory)
      .toEqual([{ topic: 'parties', text: '# Parties\n' }]);
  } finally {
    await stopHostsUnder(root);
    rmSync(program.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

test('first ingestion writes a sourced party to deal memory', async () => {
  const program = await buildProofProgram();
  const root = mkdtempSync(path.resolve('out/cli-proof-keyinfo-'));
  const pc = profile(program.file, path.join(root, 'pc'));
  try {
    const room = path.join(root, 'room');
    put(room, 'Legal/Purchase agreement.pdf', pdf('The target is Proseware Holdings.'));
    await startTeam(pc, root, room, 1, 'Key Information Proof');
    done(await pc.json('look', 'up', '--deal', '1'));

    const memory = await until('the sourced target to be written', async () => (
      done(await pc.json('memory', 'parties', '--deal', '1')).memory
    ), (rows) => rows.some(({ text }: { text: string }) => text.includes('Proseware Holdings')));
    expect(memory).toEqual([{
      topic: 'parties',
      text: '- Target: Proseware Holdings — Purchase agreement.pdf, p. 1',
    }]);
  } finally {
    await stopHostsUnder(root);
    rmSync(program.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
