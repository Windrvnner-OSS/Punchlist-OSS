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
  clear(): void;
}

/** A session kept in memory only, as the standalone host keeps a pasted key (#1739). */
export function memorySession(): SessionStore {
  let kept: ChatgptSession | undefined;
  return {
    read: () => kept,
    write(session) { kept = structuredClone(session); },
    clear() { kept = undefined; },
  };
}
