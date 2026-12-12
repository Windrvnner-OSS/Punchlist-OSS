import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { chained, expected, isKind } from '../src/domain/errors';
import { hasNativeTestChildOwner, nativeOwnedPidSignal } from './processChildGuardOwner';

function readMember(pid: number) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
    return { group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) {
    expected(error, 'ENOENT', 'ESRCH');
    return undefined;
  }
}

function sameGroup(pid: number, start: string) {
  const leader = readMember(pid);
  if (leader) return leader.start === start && leader.group === pid && leader.session === pid;
  // A detached launcher can exit before its group closes the original pipes.
  // Look for a member of the original session, not just any process with that group number.
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const member = readMember(Number(name));
    if (member?.group === pid && member.session === pid && BigInt(member.start) >= BigInt(start)) {
      const currentLeader = readMember(pid);
      return !currentLeader || currentLeader.start === start;
    }
  }
  return false;
}

export function captureOwnedGroup(child: ChildProcess): (() => Error | null) | undefined {
  const pid = child.pid;
  if (!hasNativeTestChildOwner() || process.platform !== 'linux' || pid === undefined) return undefined;
  let start: string | undefined;
  let failure: unknown;
  try {
    start = readMember(pid)?.start;
  } catch (error) {
    failure = error;
  }
  return () => {
    if (failure) return chained(`Could not capture original group ${pid}`, failure);
    try {
      if (!start || !sameGroup(pid, start)) return new Error(`Could not reverify original group ${pid}`);
      nativeOwnedPidSignal(-pid, constants.signals.SIGKILL, child);
      return null;
    } catch (error) {
      if (isKind(error, 'ESRCH')) {
        expected(error, 'ESRCH');
        return null;
      }
      return chained(`Could not deliver to original group ${pid}`, error);
    }
  };
}
