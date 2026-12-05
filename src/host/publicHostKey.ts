import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryFileName } from '../backend/temporaryFile.mjs';
import type { Install } from './install';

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
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readLinuxRecord(target: string): Promise<Buffer> {
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // #1884: Check the opened file itself even if the parent directory is shared.
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size !== KEY_BYTES) {
      throw new Error('Invalid local host record.');
    }
    const bytes = Buffer.alloc(KEY_BYTES + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== KEY_BYTES) throw new Error('Invalid local host record.');
    return bytes.subarray(0, KEY_BYTES);
  } finally {
    await file.close();
  }
}

export async function publishPublicHostKey(install: Install, _installId: string): Promise<Buffer> {
  if (install.platform !== 'linux') throw new Error('Unsupported platform for a local host record.');
  const key = randomBytes(KEY_BYTES);
  await replaceRecord(await recordPath(install), key);
  return key;
}

export async function readPublicHostKey(install: Install, _installId: string): Promise<Buffer> {
  if (install.platform !== 'linux') throw new Error('Unsupported platform for a local host record.');
  return readLinuxRecord(await recordPath(install));
}
