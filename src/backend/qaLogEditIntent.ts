import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { replaceFile } from './temporaryFile.mjs';

/** What is written before an owner file, so the next save can tell a leftover of ours from someone else's file. */
export interface Intent {
  key: string;
  sidecar: string;
  bytesBase64: string;
  host: string;
  user: string;
  profile: string;
}

const INTENT_FIELDS = ['key', 'sidecar', 'bytesBase64', 'host', 'user', 'profile'];

const isIntent = (value: unknown): value is Intent => {
  const record = value as Record<string, unknown> | null;
  return !!record && typeof record === 'object' && INTENT_FIELDS.every((field) => typeof record[field] === 'string');
};

const intentPath = (intentDir: string, key: string) =>
  path.join(intentDir, `${createHash('sha256').update(key).digest('hex')}.json`);

export function readIntent(intentDir: string, key: string): Intent | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(intentPath(intentDir, key), 'utf8'));
    return isIntent(parsed) && parsed.key === key ? parsed : undefined;
  } catch (error) {
    if (!isKind(error, 'ENOENT')) noted(error, 'reading an edit lock intent');
    return undefined;
  }
}

export function writeIntent(intentDir: string, intent: Intent): void {
  fs.mkdirSync(intentDir, { recursive: true });
  replaceFile(intentPath(intentDir, intent.key), JSON.stringify(intent));
}

export function removeIntent(intentDir: string, key: string): void {
  try {
    fs.rmSync(intentPath(intentDir, key), { force: true });
  } catch (error) {
    noted(error, 'removing an edit lock intent');
  }
}
