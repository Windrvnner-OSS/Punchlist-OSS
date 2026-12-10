import path from 'node:path';
import { makePrivateFolder, PRIVATE_FILE_MODE, replaceFile } from '../backend/temporaryFile.mjs';
import { openNodeFolder } from '../backend/nodeFolder';
import { readLocalDataFile } from '../backend/localDataFile';
import { chained, expected, isKind } from '../domain/errors';
import { keepPrivateErrorText } from '../domain/result';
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
 * whose save failed still serves the running host. Damaged bytes are set aside before the session is replaced.
 */
export function fileSession(file: string, save: typeof replaceFile = replaceFile): SessionStore {
  let kept: ChatgptSession | undefined;
  return {
    read: () => kept ?? readSessionFile(file),
    write(session) {
      const before = kept;
      kept = structuredClone(session);
      try {
        readSessionFile(file);
        makePrivateFolder(path.dirname(file));
        save(file, JSON.stringify(session), { mode: PRIVATE_FILE_MODE });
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
  const folder = openNodeFolder(path.dirname(path.resolve(file)), []);
  try {
    return readLocalDataFile(folder, path.basename(file), decodeSession, (message) => {
      noted(new Error(message), 'recovering the saved sign-in');
    });
  } catch (error) {
    const next = isKind(error, 'LOCAL_DATA_RECOVERY_PENDING')
      ? 'Restore the sign-in file from its recovery copy.'
      : 'Fix its permissions or move it away. If moved away, sign-in starts fresh. '
        + 'login --logout cannot clear an unreadable sign-in file.';
    throw chained(`The saved sign-in could not be read. ${next}`, error);
  }
}

/** A parser excerpt can include the token. The recovery copy retains the original bytes (#1739). */
function privateSessionSyntaxError(error: SyntaxError): Error {
  if (error.message === 'Unexpected end of JSON input') return error;
  const location = / at position \d+ \(line \d+ column \d+\)$/.exec(error.message)?.[0];
  const diagnostic = location ? `JSON syntax error${location}` : 'JSON syntax error (input excerpt withheld)';
  return keepPrivateErrorText(error, diagnostic);
}

function decodeSession(text: string | null): ChatgptSession | undefined {
  if (text === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    expected(error, SyntaxError);
    throw chained('The saved sign-in contains invalid JSON', privateSessionSyntaxError(error as SyntaxError));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The saved sign-in is not an object');
  }
  const saved = parsed as Record<string, unknown>;
  const clientId = optionalText(saved.clientId);
  const refreshToken = optionalText(saved.refreshToken);
  if (typeof saved.hostId !== 'string' || !saved.hostId || clientId === null || refreshToken === null) {
    throw new Error('The saved sign-in fields are unreadable');
  }
  return { hostId: saved.hostId, ...(clientId ? { clientId } : {}), ...(refreshToken ? { refreshToken } : {}) };
}
