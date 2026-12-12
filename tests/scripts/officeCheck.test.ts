// @vitest-environment node
// The LibreOffice check check:all runs first (#85): it names the converter it used and refuses one that cannot convert.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startChildAwaitingMessage } from '../childMessage';
import { processTimeout } from '../deadlines';
import { runSync } from '../processChild';
// @ts-expect-error: a plain script, with no type declarations
import { endLeftovers as stopLeftovers, SOFFICE, usableOffice as checkOffice } from '../../scripts/office-check.mjs';

const sync = ((file: string, args: string[], options: { timeout?: number }) =>
  runSync(file, args, { ...options, timeout: options.timeout ?? processTimeout })) as
  typeof import('node:child_process').spawnSync;
const usableOffice = (file = SOFFICE) => checkOffice(file, sync);
const endLeftovers = (profile: string) => stopLeftovers(profile, sync);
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
  }, processTimeout);

  it.skipIf(process.platform !== 'linux')('after a timeout ends what has the profile and nothing else', async () => {
    // a dot and a plus in the name are regex characters the process match must treat as plain text
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'office.check+'));
    const argument = `-env:UserInstallation=${pathToFileURL(profile).href}`;
    const idle = ['-e', "process.on('disconnect', () => {}); process.send('ready');", '--'];
    const stdio = ['ignore', 'ignore', 'ignore', 'ipc'] as const;
    const launch = (name: string, profileArg: string) => startChildAwaitingMessage({
      name, file: process.execPath, args: [...idle, profileArg], options: { stdio: [...stdio] },
    }, 'Office leftover fixture did not report ready');
    const leftover = launch('the Office leftover', argument);
    const longer = launch('the unrelated Office argument', `${argument}-2`);
    try {
      expect(await Promise.all([leftover.message, longer.message])).toEqual(['ready', 'ready']);
      expect(endLeftovers(profile)).toBe('');
      expect(await leftover.child.result).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect(longer.child.exitCode).toBeNull();
      expect(longer.child.signalCode).toBeNull();
      expect(longer.child.connected).toBe(true);
    } finally {
      await Promise.all([leftover.child.stop('hard'), longer.child.stop('hard')]);
      expect(await longer.child.result).toMatchObject({ code: null, signal: 'SIGKILL' });
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }, processTimeout);

  it.skipIf(process.platform !== 'linux')('says so when it cannot look for what is left', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'office-check-bin-'));
    const located = runSync('which', ['pkill'], { encoding: 'utf8', timeout: 5_000 });
    if (located.error) throw located.error;
    fs.symlinkSync(located.stdout.trim(), path.join(bin, 'pkill'));
    const original = process.env.PATH;
    process.env.PATH = bin; // pkill is found, pgrep is not
    try {
      expect(endLeftovers(path.join(bin, 'profile'))).toMatch(/could not look for LibreOffice.*ENOENT/);
    } finally {
      process.env.PATH = original;
    }
  }, processTimeout);

  it.skipIf(!hasOffice)('passes the real converter and reports its version', () => {
    expect(usableOffice().version).toMatch(/LibreOffice/);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
