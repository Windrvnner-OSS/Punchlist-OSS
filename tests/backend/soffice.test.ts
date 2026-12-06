// @vitest-environment node
// One rule for finding LibreOffice: the bundled copy, then the installed paths, then PATH.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSoffice, isFile } from '../../src/backend/soffice';

const bundledRoot = '/app/runtime/libreoffice';
const bundled = '/app/runtime/libreoffice/program/soffice';
const onPath = '/opt/tools/soffice';

function found(files: string[], options: Parameters<typeof findSoffice>[0] = {}) {
  const present = new Set(files);
  return findSoffice({ platform: 'linux', env: {}, exists: (name) => present.has(name), ...options });
}

describe('findSoffice', () => {
  it('prefers the bundled copy to an installed one and to PATH', () => {
    const files = [bundled, '/usr/bin/soffice', onPath];
    expect(found(files, { bundledRoot, env: { PATH: '/opt/tools' } })).toBe(bundled);
  });

  it('prefers an installed copy at a fixed path to PATH', () => {
    expect(found(['/usr/bin/soffice', onPath], { env: { PATH: '/opt/tools' } })).toBe('/usr/bin/soffice');
  });

  it('finds a copy reachable only through PATH', () => {
    expect(found([onPath], { env: { PATH: '/nowhere:/opt/tools' } })).toBe(onPath);
  });

  it('keeps the fixed paths in platform order', () => {
    expect(found(['/usr/bin/soffice', '/usr/local/bin/soffice'])).toBe('/usr/bin/soffice');
    expect(found(['/usr/local/bin/soffice'])).toBe('/usr/local/bin/soffice');
  });

  it('finds soffice.exe through a Windows Path variable with quoted entries', () => {
    const exe = 'D:\\Office Tools\\soffice.exe';
    const env = { Path: 'C:\\Windows;"D:\\Office Tools"' };
    expect(found([exe], { platform: 'win32', env })).toBe(exe);
  });

  it('finds the Windows install and the bundled copy', () => {
    const installed = 'C:\\Program Files\\LibreOffice\\program\\soffice.exe';
    expect(found([installed], { platform: 'win32' })).toBe(installed);
    const bundledExe = 'C:\\app\\runtime\\libreoffice\\program\\soffice.exe';
    const options = { platform: 'win32' as const, bundledRoot: 'C:\\app\\runtime\\libreoffice' };
    expect(found([bundledExe, installed], options)).toBe(bundledExe);
  });

  it('skips empty and relative PATH entries', () => {
    const files = ['soffice', './soffice', 'bin/soffice'];
    expect(found(files, { env: { PATH: ':.:bin:' } })).toBeNull();
  });

  it('skips empty and relative Windows entries and a trailing semicolon', () => {
    const files = ['soffice.exe', '.\\soffice.exe', 'bin\\soffice.exe'];
    expect(found(files, { platform: 'win32', env: { PATH: ';.;bin;' } })).toBeNull();
  });

  it('reads an upper-case Windows PATH', () => {
    const exe = 'D:\\Tools\\soffice.exe';
    expect(found([exe], { platform: 'win32', env: { PATH: 'D:\\Tools;' } })).toBe(exe);
  });

  it('falls through a bundled path that is not a file', () => {
    const files = ['/usr/bin/soffice'];
    expect(found(files, { bundledRoot })).toBe('/usr/bin/soffice');
  });

  it('reports none when nothing is installed', () => {
    expect(found([], { env: { PATH: '/opt/tools' } })).toBeNull();
    expect(found([], { platform: 'win32' })).toBeNull();
  });
});

describe('isFile', () => {
  it('accepts a file and refuses a directory or a missing path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soffice-isfile-'));
    const file = path.join(dir, 'soffice');
    fs.writeFileSync(file, '');
    expect(isFile(file)).toBe(true);
    expect(isFile(dir)).toBe(false);
    expect(isFile(path.join(dir, 'missing'))).toBe(false);
  });
});
