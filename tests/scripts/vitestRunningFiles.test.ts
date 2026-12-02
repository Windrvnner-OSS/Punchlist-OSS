// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RunningTestFiles } from '../../scripts/vitest-running-files.ts';

it('lists exactly the unfinished files across hundreds of module events', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-running-'));
  const outputFile = path.join(directory, 'gate', 'vitest-running.txt');
  const reporter = new RunningTestFiles(outputFile);
  const waiting = [
    { relativeModuleId: 'tests/app/waiting.test.ts' },
    { relativeModuleId: 'tests/backend/waiting.test.ts' },
    { relativeModuleId: 'tests/e2e/waiting.test.ts' },
  ];

  try {
    reporter.onTestRunStart();
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('');

    for (const [group, pending] of waiting.entries()) {
      reporter.onTestModuleQueued(pending);
      for (let index = 0; index < 100; index += 1) {
        const completed = { relativeModuleId: `tests/backend/case-${group}-${index}.test.ts` };
        reporter.onTestModuleQueued(completed);
        reporter.onTestModuleEnd(completed);
      }
    }

    expect(fs.readFileSync(outputFile, 'utf8')).toBe(
      'tests/app/waiting.test.ts\ntests/backend/waiting.test.ts\ntests/e2e/waiting.test.ts\n',
    );
    reporter.onTestModuleEnd(waiting[1]);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('tests/app/waiting.test.ts\ntests/e2e/waiting.test.ts\n');
    reporter.onTestModuleEnd(waiting[0]);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('tests/e2e/waiting.test.ts\n');
    reporter.onTestModuleEnd(waiting[2]);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
