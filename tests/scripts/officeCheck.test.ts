// @vitest-environment node
// The LibreOffice check check:all runs first (#85): it names the converter it used and refuses one that cannot convert.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { processTimeout } from '../deadlines';
import { spawn, spawnSync } from 'node:child_process';
// @ts-expect-error: a plain script, with no type declarations
import { endLeftovers, SOFFICE, usableOffice } from '../../scripts/office-check.mjs';
import { hasOffice, soffice } from '../backend/officePrerequisites';

describe('the LibreOffice check', () => {
  it('checks the converter the tests use', () => {
    expect(SOFFICE).toBe(soffice);
  });

  it('refuses a converter that is not there, naming it', () => {
    expect(() => usableOffice('/nowhere/soffice')).toThrow(/not found: install it at \/nowhere\/soffice/);
  });

  it.skipIf(process.platform === 'win32')('refuses a converter that runs but writes no workbook', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-check-'));
    const fake = path.join(dir, 'soffice');
    fs.writeFileSync(fake, '#!/bin/sh\necho "LibreOffice 0.0"\n', { mode: 0o755 });
    expect(() => usableOffice(fake)).toThrow(/sheet Questions came back as "\(no file\)"/);
  });

  it.skipIf(process.platform !== 'linux')('after a timeout ends what has the profile and nothing else', async () => {
    // a dot and a plus in the name are regex characters the process match must treat as plain text
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'office.check+'));
    const argument = `-env:UserInstallation=${pathToFileURL(profile).href}`;
    const idle = ['-e', "process.on('disconnect', () => {}); process.send('ready');", '--'];
    const stdio = ['ignore', 'ignore', 'ignore', 'ipc'] as const;
    const leftover = spawn(process.execPath, [...idle, argument], { stdio: [...stdio] });
    const longer = spawn(process.execPath, [...idle, `${argument}-2`], { stdio: [...stdio] });
    const gone = once(leftover, 'exit');
    const longerGone = once(longer, 'exit');
    try {
      const ready = await Promise.all([once(leftover, 'message'), once(longer, 'message')]);
      expect(ready.map(([message]) => message)).toEqual(['ready', 'ready']);
      expect(endLeftovers(profile)).toBe('');
      expect(await gone).toEqual([null, 'SIGKILL']);
      expect(longer.exitCode).toBeNull();
      expect(longer.signalCode).toBeNull();
      expect(longer.connected).toBe(true);
    } finally {
      if (leftover.exitCode === null && leftover.signalCode === null) leftover.kill('SIGKILL');
      longer.kill('SIGKILL');
      await gone;
      expect(await longerGone).toEqual([null, 'SIGKILL']);
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }, processTimeout);

  it.skipIf(process.platform !== 'linux')('says so when it cannot look for what is left', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'office-check-bin-'));
    fs.symlinkSync(spawnSync('which', ['pkill'], { encoding: 'utf8' }).stdout.trim(), path.join(bin, 'pkill'));
    const original = process.env.PATH;
    process.env.PATH = bin; // pkill is found, pgrep is not
    try {
      expect(endLeftovers(path.join(bin, 'profile'))).toMatch(/could not look for LibreOffice.*ENOENT/);
    } finally {
      process.env.PATH = original;
    }
  });

  it.skipIf(!hasOffice)('passes the real converter and reports its version', () => {
    expect(usableOffice().version).toMatch(/LibreOffice/);
  });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
