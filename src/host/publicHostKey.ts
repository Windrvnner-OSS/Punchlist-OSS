import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryFileName } from '../backend/temporaryFile.mjs';
import type { Install } from './install';
import { MAX_PROTECTED_KEY_BYTES, windowsHostKey } from './windowsHostKey';
import { noted } from '../ports/errorNotes';

const KEY_BYTES = 32;

async function recordPath(install: Install) {
  return join(await realpath(install.home), 'public-host-key');
}

async function replaceRecord(target: string, bytes: Buffer) {
  const temporary = temporaryFileName(target);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch((error) => noted(error, 'removing the temporary key file'));
    throw error;
  }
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
  await replaceRecord(await recordPath(install), bytes);
  return key;
}

export async function readPublicHostKey(install: Install, installId: string, signal?: AbortSignal): Promise<Buffer> {
  const windows = install.platform === 'win32';
  const record = await readRecord(await recordPath(install), windows);
  if (!windows) return record;
  const key = await windowsHostKey('Unprotect', installId, record, signal);
  if (key.length !== KEY_BYTES) throw new Error('Invalid local host record.');
  return key;
}
