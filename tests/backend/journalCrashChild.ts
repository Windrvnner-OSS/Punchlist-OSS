import fs from 'node:fs';
import path from 'node:path';
import { JournalFile } from '../../src/backend/journalFile';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { clock, put, related } from './journalCrashRecords';

const [, , directory, mode, boundary] = process.argv;
const name = 'ops.json';
const file = path.join(directory, name);
const journal = new JournalFile(nodeFolder(directory, []), name, clock);
const stop = (at: string) => {
  if (at !== boundary) {
    return;
  }
  process.send?.(at);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

function isJournalStage(target: string): boolean {
  const staging = path.dirname(target);
  return path.dirname(staging) === directory
    && path.basename(staging).startsWith('punchlist-staging-')
    && path.basename(target).startsWith(`${name}.`);
}

function watchStage() {
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  fs.writeFileSync = (target, data, options) => {
    if (typeof target === 'string' && isJournalStage(target)) {
      stop('before-stage');
      if (boundary === 'partial-stage') {
        const bytes = typeof data === 'string' ? Buffer.from(data) : new Uint8Array(data.buffer,
          data.byteOffset, data.byteLength);
        write(target, bytes.subarray(0, 50), options && typeof options === 'object'
          ? { ...options, flush: false } : options);
        stop('partial-stage');
      }
    }
    write(target, data, options);
  };
  fs.renameSync = (from, to) => {
    if (to === file) {
      stop('flushed-stage');
    }
    rename(from, to);
    if (to === file) {
      stop('placed');
    }
  };
}

function watchAppend() {
  const open = fs.openSync;
  const write = fs.writeSync;
  const sync = fs.fsyncSync;
  let appendFd: number | undefined;
  fs.openSync = (target, flags, mode) => {
    if (target === file && flags === 'a') {
      stop('before-append');
      appendFd = open(target, flags, mode);
      return appendFd;
    }
    return open(target, flags, mode);
  };
  fs.writeSync = (...args: unknown[]) => {
    const [fd, bytes] = args;
    if (typeof fd === 'number' && fd === appendFd && bytes instanceof Uint8Array && boundary === 'partial-append') {
      write(fd, bytes.subarray(0, 82));
      stop('partial-append');
    }
    return Reflect.apply(write, fs, args);
  };
  fs.fsyncSync = (fd) => {
    if (fd === appendFd) {
      stop('before-sync');
    }
    sync(fd);
    if (fd === appendFd) {
      stop('synced');
    }
  };
}

watchStage();
if (mode === 'compact') {
  for (const mutation of related(2)) {
    journal.commit([mutation]);
  }
  watchAppend();
  journal.commit([put('two')]);
} else {
  watchAppend();
  journal.commit(mode === 'first' ? related(1) : [put('two')]);
}
stop('acknowledged');
