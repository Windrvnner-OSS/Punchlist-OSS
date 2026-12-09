import fs from 'node:fs';
import path from 'node:path';
import { makePrivateFolder, replaceFile } from '../backend/temporaryFile.mjs';
import { noted } from '../ports/errorNotes';

export interface ChatgptSession {
  /** `urn:uuid:` id of this PC's registration, chosen before the first sign-in and never changed */
  hostId: string;
  /** the client id OpenAI issued at registration */
  clientId?: string;
  refreshToken?: string;
}

export interface SessionStore {
  read(): ChatgptSession | undefined;
  /** throws when the session could not be kept */
  write(session: ChatgptSession): void;
}

/**
 * The session saved in this PC's own app folder, readable by its owner only (file mode 0600; on Windows the
 * folder's own access rules apply), so a restart signs in again without the browser and each PC signs in once
 * (#1739). The last good session is also kept in memory: a rotated refresh token
 * whose save failed still serves the running host. An unusable file reads as signed out and the next write replaces it.
 */
export function fileSession(file: string, save: typeof replaceFile = replaceFile): SessionStore {
  let kept: ChatgptSession | undefined;
  return {
    read: () => kept ?? readSessionFile(file),
    write(session) {
      const before = kept;
      kept = structuredClone(session);
      try {
        makePrivateFolder(path.dirname(file));
        save(file, JSON.stringify(session), { mode: 0o600 });
      } catch (error) {
        // Only a new token is worth keeping unsaved; a removal that failed must not look done on a retry.
        if (!session.refreshToken) kept = before;
        throw error;
      }
    },
  };
}

/** a string field that is absent or non-empty, else null for a field of the wrong kind */
function optionalText(value: unknown) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value ? value : null;
}

function readSessionFile(file: string): ChatgptSession | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const clientId = optionalText(saved.clientId);
    const refreshToken = optionalText(saved.refreshToken);
    if (typeof saved.hostId !== 'string' || !saved.hostId) return undefined;
    if (clientId === null || refreshToken === null) return undefined;
    return { hostId: saved.hostId, ...(clientId ? { clientId } : {}), ...(refreshToken ? { refreshToken } : {}) };
  } catch (error) {
    // no saved file is a first run; a file that cannot be read or parsed is recorded
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') noted(error, 'The saved sign-in file could not be read');
    return undefined;
  }
}
