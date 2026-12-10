import fs from 'node:fs';

/** Make the named folders refuse listings as if closed by data-room permissions. Returns the undo. */
export function bar(set: () => string[]) {
  const readSync = fs.readdirSync;
  const readAsync = fs.promises.readdir;
  const check = (folder: unknown) => {
    if (typeof folder === 'string' && set().includes(folder)) {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
  };
  fs.readdirSync = ((folder, ...args) => {
    check(folder);
    return Reflect.apply(readSync, fs, [folder, ...args]);
  }) as typeof readSync;
  fs.promises.readdir = (async (folder, ...args) => {
    check(folder);
    return Reflect.apply(readAsync, fs.promises, [folder, ...args]);
  }) as typeof readAsync;
  return () => {
    fs.readdirSync = readSync;
    fs.promises.readdir = readAsync;
  };
}
