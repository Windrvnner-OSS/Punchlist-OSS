import { expect, it } from 'vitest';
import { reporter } from '../../src/cli/report';
import { ok } from '../../src/domain/result';
import type { ActionOutcome } from '../../src/app/dispatchCatalog';

const notice = '"Terms v2.pdf" is no longer in the room; "Terms v1.pdf" is now current.';

function families(count: number, missing: number): ActionOutcome {
  const listed = Array.from({ length: count }, (_, at) => ({
    name: `Family ${at}`,
    drafts: [{ docId: `d${at}`, gone: at < missing, ...(at < missing ? { notice: `${at}: ${notice}` } : {}) }],
  }));
  return { kind: 'action', data: { page: 1, pages: 1, total: count, families: listed, problems: [] } };
}

function run(format: 'text' | 'json', command: string, outcome: ActionOutcome) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = reporter({
    stdout: { write: (text) => { stdout.push(text); } },
    stderr: { write: (text) => { stderr.push(text); } },
  }, format);
  const exit = cli.show(command, null, ok(outcome));
  return { exit, stdout: stdout.join(''), stderr: stderr.join('') };
}

it('writes one Warning line per missing newest draft to stderr and keeps exit 0', () => {
  const { exit, stdout, stderr } = run('text', 'families', families(2000, 120));
  expect(exit).toBe(0);
  const lines = stderr.trim().split('\n');
  expect(lines).toHaveLength(120);
  expect(lines[0]).toBe(`Warning: 0: ${notice}`);
  expect(stdout).toContain('"notice"');
});

it('escapes control characters in the warning line and writes none when nothing is missing', () => {
  const odd = families(1, 1);
  (odd as { data: { families: { drafts: { notice: string }[] }[] } }).data.families[0].drafts[0].notice = 'a\nb';
  expect(run('text', 'families', odd).stderr).toBe('Warning: a\\nb\n');
  expect(run('text', 'families', families(5, 0)).stderr).toBe('');
});

it('keeps the notice in JSON and writes no stderr warning', () => {
  const { stdout, stderr } = run('json', 'families', families(3, 1));
  expect(stderr).toBe('');
  expect(stdout).toContain('is no longer in the room');
});

it('warns for the drafts GetDocument lists', () => {
  const data = { drafts: [{ docId: 'a', gone: true, notice }, { docId: 'b' }] };
  expect(run('text', 'docs', { kind: 'action', data }).stderr).toBe(`Warning: ${notice}\n`);
});
