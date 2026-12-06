// @vitest-environment node
// One rule for finding LibreOffice: the bundled copy, then the installed paths, then PATH.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSoffice, isExecutableFile } from '../../src/backend/soffice';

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

  it('keeps a PATH entry as written, so a folder reached through a link and `..` still resolves', () => {
    const entry = '/opt/link/..';
    expect(found(['/opt/link/../soffice'], { env: { PATH: entry } })).toBe('/opt/link/../soffice');
  });

  it('keeps a backslash that ends a Linux folder name', () => {
    const entry = '/opt/office\\';
    expect(found(['/opt/office\\/soffice'], { env: { PATH: entry } })).toBe('/opt/office\\/soffice');
  });

  it('skips a Windows entry that depends on the current drive', () => {
    expect(found(['\\Tools\\soffice.exe'], { platform: 'win32', env: { PATH: '\\Tools' } })).toBeNull();
  });

  it('reports none when nothing is installed', () => {
    expect(found([], { env: { PATH: '/opt/tools' } })).toBeNull();
    expect(found([], { platform: 'win32' })).toBeNull();
  });
});

describe('isExecutableFile', () => {
  it('accepts an executable file and refuses a folder, a missing path or a file that cannot run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soffice-isfile-'));
    const program = path.join(dir, 'soffice');
    fs.writeFileSync(program, '', { mode: 0o755 });
    expect(isExecutableFile(program)).toBe(true);
    expect(isExecutableFile(dir)).toBe(false);
    expect(isExecutableFile(path.join(dir, 'missing'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a file without execute permission', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soffice-noexec-'));
    const stub = path.join(dir, 'soffice');
    fs.writeFileSync(stub, '', { mode: 0o644 });
    expect(isExecutableFile(stub)).toBe(false);
  });
});
