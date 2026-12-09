import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { PRIVATE_FILE_MODE, replaceFile } from '../backend/temporaryFile.mjs';
import type { Install } from './install';
import { KEY_RUN_MS, MAX_PROTECTED_KEY_BYTES, windowsHostKey } from './windowsHostKey';

const KEY_BYTES = 32;

async function recordPath(install: Install) {
  return join(await realpath(install.home), 'public-host-key');
}

// The 32-byte key is replaced whole and private: written, flushed and moved over by the app's one safe-write helper.
function replaceRecord(target: string, bytes: Buffer) {
  replaceFile(target, bytes, { mode: PRIVATE_FILE_MODE });
}

// #1884: Check the opened file itself even if the parent directory is shared.
function isPrivateLinuxKey(info: Stats) {
  return info.uid === process.getuid?.() && (info.mode & 0o077) === 0 && info.size === KEY_BYTES;
}

async function readRecord(target: string, windows: boolean): Promise<Buffer> {
  const flags = windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(target, flags);
  try {
    const info = await file.stat();
    const validSizeAndAccess = windows
      ? info.size > 0 && info.size <= MAX_PROTECTED_KEY_BYTES
      : isPrivateLinuxKey(info);
    if (!info.isFile() || !validSizeAndAccess) throw new Error('Invalid local host record.');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) throw new Error('Invalid local host record.');
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function publishPublicHostKey(install: Install, installId: string): Promise<Buffer> {
  const key = randomBytes(KEY_BYTES);
  const bytes = install.platform === 'win32' ? await windowsHostKey('Protect', installId, key) : key;
  replaceRecord(await recordPath(install), bytes);
  return key;
}

async function readKeyRecord(install: Install, installId: string, signal: AbortSignal): Promise<Buffer> {
  const windows = install.platform === 'win32';
  const record = await readRecord(await recordPath(install), windows);
  if (!windows) return record;
  // A read that outlived its bound must not start a child nobody waits for.
  signal.throwIfAborted();
  const key = await windowsHostKey('Unprotect', installId, record, signal);
  if (key.length !== KEY_BYTES) throw new Error('Invalid local host record.');
  return key;
}

/**
 * The client's local key read has its own bound, apart from the hello deadline that waits on the peer: a slow machine
 * delays it, and a stuck file system still ends it with a reason instead of waiting forever.
 */
export async function readPublicHostKey(install: Install, installId: string): Promise<Buffer> {
  const pending = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Reading the local host record took longer than ${KEY_RUN_MS} ms.`));
      pending.abort();
    }, KEY_RUN_MS);
  });
  try {
    return await Promise.race([readKeyRecord(install, installId, pending.signal), stuck]);
  } finally {
    clearTimeout(timer);
  }
}
