// @vitest-environment node
import fs from 'node:fs';
import { expect, it } from 'vitest';
import { guardFiles } from '../../scripts/host-confirmation-tests.mjs';

const workflow = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

/** The text of one top-level job, up to the next job or comment at the same indent. */
function job(name: string) {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}(#|[a-z][\w-]*:)/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

/** Each `vitest run` command; a folded `>-` scalar continues on the more indented lines that follow it. */
function vitestLines(text: string) {
  const commands: string[] = [];
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    if (!lines[at].includes('>-') && !lines[at].includes('vitest run')) continue;
    let command = lines[at];
    const indent = lines[at].search(/\S/);
    while (lines[at + 1]?.search(/\S/) > indent && command.includes('>-')) {
      at += 1;
      command += ` ${lines[at].trim()}`;
    }
    if (command.includes('vitest run')) commands.push(command);
  }
  return commands;
}

it('runs only the confirmation files in the Linux cli job, because the unit shards run every other test', () => {
  const lines = vitestLines(job('cli'));
  expect(lines).toHaveLength(1);
  for (const file of guardFiles as string[]) expect(lines[0]).toContain(file);
  expect(lines[0]).not.toContain('tests/cli');
  expect(job('cli')).toContain('check-host-confirmation-tests.mjs');
});

it('runs each confirmation file in the Windows guard part and in no other Windows part', () => {
  const part = job('cli-windows-part');
  const guard = vitestLines(part).filter((line) => guardFiles.every((file: string) => line.includes(file)));
  expect(guard).toHaveLength(1);
  const exclusions = part.match(/PUNCHLIST_EXCLUDE_TESTS:[\s\S]*?(?=\n {8}run:)/g) ?? [];
  expect(exclusions.length).toBeGreaterThan(0);
  for (const line of exclusions) for (const file of guardFiles as string[]) expect(line).toContain(file);
  expect(part).toContain('check-host-confirmation-tests.mjs');
});

it('keeps the end-to-end proofs out of the Windows host parts', () => {
  expect(job('cli-windows-part')).toMatch(/PUNCHLIST_EXCLUDE_TESTS: \|-\n +tests\/host\/cliProof\*/);
});
