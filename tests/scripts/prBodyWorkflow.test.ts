// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/pr-body-attribution.yml', 'utf8');
const lines = workflow.split('\n').filter((line) => !line.trim().startsWith('#'));
const text = lines.join('\n');

// The pull_request_target trigger made every run of this workflow end in startup_failure on this repository, so
// no run executed and nothing was checked. The pull_request trigger starts and runs the check.
it('runs on the pull_request event, not pull_request_target', () => {
  expect(text).toMatch(/^on:\n {2}pull_request:\n/m);
  expect(text).not.toContain('pull_request_target');
});

it('runs again when the title or description is edited', () => {
  expect(text).toMatch(/types: \[[^\]]*\bedited\b[^\]]*\]/);
  expect(text).toMatch(/types: \[[^\]]*\bopened\b[^\]]*\]/);
});

it('keeps the job name that a required check refers to', () => {
  expect(text).toMatch(/^ {2}pr-body-attribution:\n/m);
});

it('grants read permissions only', () => {
  const permissions = text.match(/^permissions:\n((?: {2}.+\n)+)/m)?.[1] ?? '';
  expect(permissions).toContain('pull-requests: read');
  expect(permissions).not.toMatch(/: write/);
});
