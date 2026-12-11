// @vitest-environment node
import { runSync } from '../processChild';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.setConfig(processDeadlines('testTimeout'));

const biome = path.resolve('node_modules/@biomejs/biome/bin/biome');
const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lintSample(file: string, source: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'expect-ok-'));
  directories.push(dir);
  copyFileSync('biome.json', path.join(dir, 'biome.json'));
  mkdirSync(path.join(dir, 'scripts/grit'), { recursive: true });
  copyFileSync('scripts/grit/keep-the-error.grit', path.join(dir, 'scripts/grit/keep-the-error.grit'));
  copyFileSync('scripts/grit/require-expect-ok.grit', path.join(dir, 'scripts/grit/require-expect-ok.grit'));
  copyFileSync('scripts/grit/render-the-error.grit', path.join(dir, 'scripts/grit/render-the-error.grit'));
  runSync('git', ['init', '-q'], { timeout: processTimeout, cwd: dir });
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), `import { expect } from 'vitest';\n${source}\n`);
  const args = [biome, 'lint', '--diagnostic-level=error', '--reporter=json', file];
  const run = runSync(process.execPath, args, { timeout: processTimeout, cwd: dir, encoding: 'utf8' });
  const report = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string }[] };
  return { status: run.status, messages: report.diagnostics.map((entry) => entry.message) };
}

const equalsTrue = '.toBe(true);';

it.each([
  `expect(result.ok)${equalsTrue}`,
  `expect(result.ok, "context")${equalsTrue}`,
  `expect(result?.ok)${equalsTrue}`,
  `expect(result?.ok, "context")${equalsTrue}`,
  `expect((await produce()).ok)${equalsTrue}`,
  `expect(\n  result.ok,\n)${equalsTrue}`,
])('rejects %s', (source) => {
  expect(lintSample('tests/sample.ts', source)).toEqual({
    status: 1,
    messages: ['Use expectOk(result) to show the full failure.'],
  });
});

it.each([
  ['tests/sample.ts', 'expect(() => expectOk(result)).not.toThrow();'],
  ['tests/sample.ts', 'expect(result.ok).toBe(false);'],
  ['tests/sample.ts', 'const responseOk = new Response().ok;\nexpect(responseOk).toBe(true);'],
  ['src/sample.ts', `expect(result.ok)${equalsTrue}`],
])('accepts %s with %s', (file, source) => {
  expect(lintSample(file, source)).toEqual({ status: 0, messages: [] });
});
