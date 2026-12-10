// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { unusable } from '../../src/backend/teamFolderFiles';
import { processTimeout } from '../deadlines';

function withDeniedAccess(folder: string, denied: 'list' | 'create', check: () => void) {
  fs.mkdirSync(folder);
  const windows = process.platform === 'win32';
  const everyone = '*S-1-1-0';
  try {
    if (windows) {
      const right = denied === 'list' ? 'RD' : 'WD';
      execFileSync('icacls.exe', [folder, '/deny', `${everyone}:(${right})`], { timeout: processTimeout,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      fs.chmodSync(folder, denied === 'list' ? 0o300 : 0o500);
    }
    check();
  } finally {
    if (windows) {
      execFileSync('icacls.exe', [folder, '/remove:d', everyone], {
        timeout: processTimeout, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      fs.chmodSync(folder, 0o700);
    }
  }
}

function checkInjectedDenials(noList: string, noWrite: string, code: string) {
  // Root bypasses mode bits. Inject the filesystem errors underneath the real folder probe instead.
  fs.mkdirSync(noList);
  fs.mkdirSync(noWrite);
  const denied = Object.assign(new Error(`Permission denied: ${code}`), { code });
  const list = fs.readdirSync;
  const write = fs.writeFileSync;
  const listing = vi.spyOn(fs, 'readdirSync').mockImplementation((folder, options) => {
    if (folder === noList) throw denied;
    return Reflect.apply(list, fs, [folder, options]);
  });
  const writing = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (typeof file === 'string' && path.dirname(file) === noWrite) throw denied;
    write(file, data, options);
  });
  try {
    expect(unusable(noList)).toBe('you don’t have permission to it');
    expect(unusable(noWrite)).toBe('you don’t have permission to it');
  } finally {
    listing.mockRestore();
    writing.mockRestore();
  }
}

function checkActualDenials(noList: string, noWrite: string) {
  const permissionDenied = expect.objectContaining({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });
  withDeniedAccess(noList, 'list', () => {
    expect(() => fs.readdirSync(noList)).toThrow(permissionDenied);
    expect(unusable(noList)).toBe('you don’t have permission to it');
  });
  withDeniedAccess(noWrite, 'create', () => {
    expect(fs.readdirSync(noWrite)).toEqual([]);
    expect(() => fs.writeFileSync(path.join(noWrite, 'probe'), '')).toThrow(permissionDenied);
    expect(unusable(noWrite)).toBe('you don’t have permission to it');
  });
}

it.each(['EACCES', 'EPERM'])('reports %s on list and write without leaving a probe', (code) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-permissions-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const noList = path.join(root, 'no list');
  const noWrite = path.join(root, 'no write');
  const readable = path.join(root, 'readable');
  fs.mkdirSync(readable);
  if (process.getuid?.() === 0) checkInjectedDenials(noList, noWrite, code);
  else checkActualDenials(noList, noWrite);
  expect(unusable(readable)).toBeNull();
  expect([noList, noWrite, readable].map((folder) => fs.readdirSync(folder))).toEqual([[], [], []]);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
