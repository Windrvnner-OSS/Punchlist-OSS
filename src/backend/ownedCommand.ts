/**
 * How LibreOffice is started so that it ends when the app that started it ends, on a crash or a kill too.
 *
 * Linux: the kernel sends the launcher a TERM when its parent ends (`setpriv --pdeathsig`), and a small shell turns
 * that into a KILL of the whole process group, because the signal is not passed on to the launcher's own children
 * (`soffice.bin` stays behind otherwise). The signal follows the thread that started the program, so the converter
 * must start it from the host's main thread. `setpriv` is part of util-linux 2.33 or later. The signal is only sent if
 * the parent is alive when `setpriv` sets it, so the shell then checks that its parent is still the owner and ends
 * the group if not (the same check Chromium makes after `prctl(PR_SET_PDEATHSIG)`, `base/process/launch_posix.cc`).
 *
 * Windows: nothing is added. libuv puts a program that is not detached into a job object that ends with the host
 * (src/win/process.c), and LibreOffice's `--headless` launcher sets ATTACHED_PARENT_PROCESSID so that `soffice.bin`
 * ends itself when the launcher does (desktop/win32/source/loader.cxx, sal/osl/w32/dllentry.cxx).
 * Decision: LibreOffice ends with the host, by the parent-death signal on Linux and by the job object and
 * LibreOffice's parent monitor on Windows.
 */

/**
 * The program and arguments to start for the program `cmd` with `args`, and whether it must be started `detached`.
 * On Linux it must: the trap kills the whole process group, so the program has to lead a group of its own or it
 * would take the owner's group with it. `ownerPid` is the process that must still be its parent once it runs.
 */
export function ownedCommand(
  cmd: string, args: string[], platform: NodeJS.Platform = process.platform, ownerPid = process.pid,
): { file: string; args: string[]; detached: boolean } {
  if (platform === 'win32') return { file: cmd, args, detached: false };
  const killGroup = 'trap "kill -KILL 0" TERM; [ "$PPID" = "$1" ] || kill -KILL 0; shift; "$@" & wait $!';
  const wrapped = ['--pdeathsig', 'TERM', '--', 'sh', '-c', killGroup, 'sh', String(ownerPid), cmd, ...args];
  return { file: 'setpriv', args: wrapped, detached: true };
}
