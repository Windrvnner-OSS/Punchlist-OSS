// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** every .ts file under src, relative to the repository */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

const root = path.resolve(__dirname, '../..');
const files = sourceFiles(path.join(root, 'src')).map((file) => path.relative(root, file).split(path.sep).join('/'));
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

/**
 * Every place the app starts a child process, and why it is the owner's concern. A new file that starts one fails
 * here until it is listed with its reason. Dynamic import() and require() are not scanned.
 */
const startsChildren: Record<string, string> = {
  'src/backend/officeProcess.ts': 'LibreOffice: ends with the host (see ownedCommand.ts)',
  'src/host/connect.ts': 'the background host is detached on purpose and owned by the host lifecycle',
  'src/host/openSystemBrowser.ts': 'a hand-off to the person\'s browser, which must outlive the app',
  'src/backend/processIdentity.ts': 'short, time-bounded lookups of one process\'s start time (ps, PowerShell)',
  'src/host/platform.ts': 'short, time-bounded lookups (reg, whoami, tasklist)',
  'src/host/windowsHostKey.ts': 'one time-bounded PowerShell call with no children',
  'src/host/windowsPipeAccess.ts': 'one time-bounded PowerShell call with no children',
  'src/host/meaningWorker.ts': 'a worker thread: ends with its process',
  'src/host/meaningWorkerClient.ts': 'a worker thread: close() terminates it after a deadline',
  'src/host/meaningWorkerEntry.ts': 'a worker thread: ends with its process',
};

describe('child processes have an owner', () => {
  it('only the listed files start a child process or a worker', () => {
    const importing = files.filter((file) => /from ['"](node:)?(child_process|worker_threads)['"]/.test(read(file)));
    expect(importing.sort()).toEqual(Object.keys(startsChildren).sort());
  });
});
