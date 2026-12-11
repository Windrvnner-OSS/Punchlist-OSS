import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chained } from '../../src/domain/errors.ts';
import { processTimeout, waitedTestTimeout } from '../deadlines.ts';

const installer = fileURLToPath(new URL('../../scripts/ci-install-office-windows.ps1', import.meta.url));
const stub = `
const fs = require('node:fs');
const path = require('node:path');
const log = process.env.PUNCHLIST_INSTALL_LOG;
fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\\n');
const attempts = fs.readFileSync(log, 'utf8').trimEnd().split('\\n').length;
const failures = Number(process.env.PUNCHLIST_INSTALL_FAILURES);
if (attempts <= failures) process.exit(1);
if (attempts > failures + Number(process.env.PUNCHLIST_INSTALL_MISSING_EXE)) {
  const program = path.join(process.env.PUNCHLIST_TEST_PROGRAM_FILES, 'LibreOffice', 'program');
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, 'soffice.exe'), '');
}
`;

function runInstaller(context, { failures = 0, missingExe = 0 } = {}) {
  const room = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-'));
  context.after(() => fs.promises.rm(room, { recursive: true, force: true }), { timeout: processTimeout });
  const stubFile = path.join(room, 'installer.cjs');
  const calls = path.join(room, 'calls');
  const githubPath = path.join(room, 'github-path');
  const programFiles = path.join(room, 'Program Files');
  fs.writeFileSync(stubFile, stub);
  fs.writeFileSync(calls, '');
  fs.writeFileSync(githubPath, '');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(room, 'choco.cmd'), '@"%PUNCHLIST_TEST_NODE%" "%PUNCHLIST_TEST_STUB%" %*\r\n');
  } else {
    fs.writeFileSync(path.join(room, 'choco'), '#!/bin/sh\nexec "$PUNCHLIST_TEST_NODE" "$PUNCHLIST_TEST_STUB" "$@"\n',
      { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  // Windows uses case-insensitive names when building the child environment.
  const overridden = ['path', 'github_path'];
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !overridden.includes(key.toLowerCase())),
  );
  // Set ProgramFiles inside PowerShell, because Windows can restore it while launching the process.
  const command = '$env:ProgramFiles = $env:PUNCHLIST_TEST_PROGRAM_FILES; & $env:PUNCHLIST_TEST_INSTALLER';
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    timeout: processTimeout,
    env: {
      ...inherited,
      PATH: [room, process.env[pathKey]].join(path.delimiter),
      GITHUB_PATH: githubPath,
      PUNCHLIST_TEST_PROGRAM_FILES: programFiles,
      PUNCHLIST_TEST_INSTALLER: installer,
      PUNCHLIST_TEST_NODE: process.execPath,
      PUNCHLIST_TEST_STUB: stubFile,
      PUNCHLIST_INSTALL_LOG: calls,
      PUNCHLIST_INSTALL_RETRY_SECONDS: '0',
      PUNCHLIST_INSTALL_FAILURES: String(failures),
      PUNCHLIST_INSTALL_MISSING_EXE: String(missingExe),
    },
  });
  if (result.error) {
    throw chained(`Could not run the installer fixture\n${result.stdout ?? ''}${result.stderr ?? ''}`, result.error);
  }
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean),
    published: fs.readFileSync(githubPath, 'utf8').split(/\r?\n/).filter(Boolean),
    program: path.join(programFiles, 'LibreOffice', 'program'),
  };
}

// Each attempt is bounded: Chocolatey's own limit is 45 minutes, longer than the 30-minute job, so one hung
// download would end the job before any retry ran.
const installArgs = 'install libreoffice-fresh --no-progress -y --execution-timeout 150';

for (const { name, failures, missingExe, attempts } of [
  { name: 'successful install', attempts: 1 },
  { name: 'two nonzero exits', failures: 2, attempts: 3 },
  { name: 'four nonzero exits', failures: 4, attempts: 5 },
  { name: 'two zero exits without an executable', missingExe: 2, attempts: 3 },
]) {
  test(`publishes the LibreOffice path after ${name}`, { timeout: waitedTestTimeout }, (context) => {
    const result = runInstaller(context, { failures, missingExe });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.calls, Array(attempts).fill(installArgs));
    assert.deepEqual(result.published, [result.program]);
  });
}

test('fails without publishing a path after five failed installs', { timeout: waitedTestTimeout }, (context) => {
  const result = runInstaller(context, { failures: 5 });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, Array(5).fill(installArgs));
  assert.match(result.output, /LibreOffice setup failed.*choco/i);
  assert.deepEqual(result.published, []);
});

test('fails without publishing a path if the installer leaves no executable', {
  timeout: waitedTestTimeout,
}, (context) => {
  const result = runInstaller(context, { missingExe: 5 });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, Array(5).fill(installArgs));
  assert.match(result.output, /soffice\.exe/);
  assert.deepEqual(result.published, []);
});
