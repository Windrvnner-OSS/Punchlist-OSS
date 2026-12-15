// #2451: A process that holds the edit lock on a log until it is killed. Mode "hold" takes the lock and waits;
// mode "save" saves the log under the lock and waits right after the live workbook has moved aside.
import fs from 'node:fs';
import path from 'node:path';
import { editLocks } from '../../src/backend/qaLogEditLock';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';

const [, , folder, file, mode] = process.argv;
const locks = editLocks({ user: 'me', host: 'pc1', profile: 'file:///profile-a' });
const held = locks.acquire(folder, file);
if (held.status !== 'held') throw new Error(`The child could not take the lock: ${JSON.stringify(held)}`);

/** Tell the test where this process stands, then wait to be killed. */
function stopAt(at: string): void {
  process.send?.(at);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (mode === 'hold') stopAt('held');
const live = path.join(folder, file);
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (String(from) === live) stopAt('moved');
};
const was = sha256(fs.readFileSync(live));
const edit = Buffer.from('child edit');
saveLog({ folder, file, bytes: edit, was, at: new Date(), claim: held.claim, identity: locks.identity });
