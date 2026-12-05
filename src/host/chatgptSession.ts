/**
 * What the ChatGPT account sign-in keeps between runs, apart from the access token the holder has: the host id and the
 * client id OpenAI issued, which must outlive a sign-out of the access token, and the refresh and ID tokens (#1739).
 * One file on this PC, encrypted like the other tokens, written whole and renamed into place so a failed write never
 * leaves half a session. A failed write is an error: a rotated refresh token that was not saved must not be used.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Crypt } from './credentialCrypt';

export interface ChatgptSession {
  /** `urn:uuid:` id of this PC's registration, chosen before the first sign-in and never changed */
  hostId: string;
  /** the client id OpenAI issued at registration */
  clientId?: string;
  refreshToken?: string;
  idToken?: string;
}

export interface SessionStore {
  read(): ChatgptSession | undefined;
  /** throws when the session could not be kept */
  write(session: ChatgptSession): void;
}

const PREFIX = 'punchlist-chatgpt-session-v1\n';

/** Where an OS cannot encrypt for the local user, retain the session only while the host is running. */
export function chatgptSession(dir: string, crypt: Crypt): SessionStore {
  if (crypt.available()) return sessionFile(dir, crypt);
  let session: ChatgptSession | undefined;
  return { read: () => session, write: (next) => { session = next; } };
}

export function sessionFile(dir: string, crypt: Crypt, name = 'chatgpt-session.bin'): SessionStore {
  const file = path.join(dir, name);
  return {
    read() {
      try {
        if (!crypt.available() || !fs.existsSync(file)) return undefined;
        const text = crypt.decrypt(fs.readFileSync(file));
        return text.startsWith(PREFIX) ? parse(text.slice(PREFIX.length)) : undefined;
      } catch { return undefined; }
    },
    write(session) {
      if (!crypt.available()) throw new Error('This PC cannot keep the sign-in encrypted.');
      fs.mkdirSync(dir, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temporary, crypt.encrypt(PREFIX + JSON.stringify(session)), { mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
    },
  };
}

function parse(text: string): ChatgptSession | undefined {
  const value = JSON.parse(text) as Partial<ChatgptSession>;
  if (typeof value.hostId !== 'string' || !value.hostId) return undefined;
  const text_ = (field: unknown) => (typeof field === 'string' && field ? field : undefined);
  return {
    hostId: value.hostId, clientId: text_(value.clientId),
    refreshToken: text_(value.refreshToken), idToken: text_(value.idToken),
  };
}
