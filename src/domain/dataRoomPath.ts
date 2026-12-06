export const fullDataRoomPathMessage = 'Give the full path of the data room folder';

const posixRoot = /^\//;
const windowsRoot = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i;

/** Either spelling is valid at the portable catalog boundary (#1885). */
export const dataRoomPathPattern = new RegExp(`${posixRoot.source}|${windowsRoot.source}`, 'i');

/** A Windows root without a drive or UNC share still depends on the current drive. */
export function isFullDataRoomPath(path: string, platform: 'win32' | 'posix'): boolean {
  return (platform === 'win32' ? windowsRoot : posixRoot).test(path);
}
