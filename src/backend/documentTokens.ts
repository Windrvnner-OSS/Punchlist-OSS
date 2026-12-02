import { randomUUID } from 'node:crypto';

/** A token stays valid throughout the lifetime of its document service. */
export function documentTokens() {
  const filesByToken = new Map<string, string>();
  const tokensByFile = new Map<string, string>();
  return {
    tokenFor(absolute: string) {
      const existing = tokensByFile.get(absolute);
      if (existing) return existing;
      const token = randomUUID();
      filesByToken.set(token, absolute);
      tokensByFile.set(absolute, token);
      return token;
    },
    fileFor: (token: string) => filesByToken.get(token) ?? null,
  };
}
