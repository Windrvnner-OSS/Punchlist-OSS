/**
 * The only ways code handles a caught error (Decision: No error is thrown away). An error is wrapped with `chained`,
 * which keeps it as the cause. It is ignored only with `expected`, for the one kind of error the code expects, or with
 * `noted` (src/ports/errorNotes.ts), which records it. `scripts/grit/keep-the-error.grit` fails the build otherwise.
 */
/** the fields of a thrown value that callers key on, kept on an error that wraps it */
export const copiedFields = (error: unknown) => {
  const { code, status, model, provider, signedOut, stopCut } = (error ?? {}) as {
    code?: string;
    status?: number;
    model?: string;
    provider?: string;
    signedOut?: true;
    stopCut?: true;
  };
  return {
    ...quotaKind(error),
    ...(code !== undefined ? { code } : {}),
    ...(signedOut === true ? { signedOut } : {}),
    ...(stopCut !== undefined ? { stopCut } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
};

/** Keep the spend-cap marker across error and Result boundaries, without changing their existing kinds (#450). */
export const quotaKind = (from: unknown) =>
  (from as { reason?: string } | null)?.reason === 'quota' ? { reason: 'quota' as const } : {};

export const keepKind = <T extends object>(from: unknown, to: T) => Object.assign(to, quotaKind(from));

/** an error with the fields callers key on, which are copied from the error it wraps */
export type ChainedError = Error & {
  code?: string;
  status?: number;
  model?: string;
  signedOut?: true;
  provider?: string;
  stopCut?: true;
  reason?: 'quota';
};

/**
 * An error that says what was being done and keeps the caught error as its cause. `what` never repeats the cause's
 * words: the chain prints them (`errorText`).
 */
export const chained = (what: string, cause: unknown): ChainedError =>
  Object.assign(new Error(what, { cause }), copiedFields(cause));

/**
 * Resolves when `promise` has settled, however it settled, and never rejects. For work that must wait for an earlier
 * step to end: the error stays with whoever awaits that step, so it is not thrown away here.
 */
export const whenSettled = (promise: Promise<unknown>): Promise<void> => {
  // the one place a rejection is dropped on purpose: whoever awaits `promise` itself still gets it. It takes the same
  // number of ticks as `.catch(() => undefined)`, which queues and ordering code relies on.
  const settled = (): void => undefined;
  return promise.then(settled, settled);
};

/**
 * Returns when `error` is the kind the caller expects: its `code` is one of `kinds`, or it is an instance of a class in
 * `kinds` (for example a missing file, or a tolerated bad JSON text). Any other error is thrown again unchanged.
 */
export function expected(error: unknown, ...kinds: ErrorKind[]): void {
  if (!isKind(error, ...kinds)) throw error;
}

/** A code (such as a file error's `ENOENT`) or an error class an error can be. */
export type ErrorKind = string | (new (...args: never[]) => Error);

/** Whether `error` has one of the codes in `kinds`, or is an instance of one of the classes in `kinds`. */
export function isKind(error: unknown, ...kinds: ErrorKind[]): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return kinds.some((kind) => (typeof kind === 'string' ? code === kind : error instanceof kind));
}

const xmlEntities: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function embeddedBase64(bytes: Buffer, offset: number): string {
  const aligned = offset === 0 ? bytes : Buffer.concat([Buffer.alloc(offset), bytes]);
  // Keep only six-bit characters made entirely from secret bits (floor: the last one differs once more bytes follow).
  const first = Math.ceil(offset * 8 / 6);
  const end = Math.floor(aligned.length * 8 / 6);
  return aligned.toString('base64').slice(first, end);
}

// #2140: Like the GitHub Actions runner, look for fixed encoded forms at each Base64 byte alignment.
function secretForms(secret: string): string[] {
  const bytes = Buffer.from(secret);
  const encodedForms = [
    secret.replace(/[&<>"']/g, (character) => xmlEntities[character]),
    bytes.toString('base64'),
    ...[0, 1, 2].map((offset) => embeddedBase64(bytes, offset)),
  ];
  return [
    secret,
    encodeURIComponent(secret),
    new URLSearchParams({ secret }).toString().slice('secret='.length),
    JSON.stringify(secret).slice(1, -1),
    // #2140: a form under 4 characters would mask ordinary words, so it is not looked for.
    ...encodedForms.filter((form) => form.length >= 4),
  ];
}

/** The spellings a request or reply can carry, including form and JSON encoding. */
export function secretSpellings(secrets: string[]): string[] {
  return secrets.filter(Boolean).flatMap(secretForms);
}

/** What a service said, with the credential removed in case the service echoed the request back. */
export function withoutSecrets(text: string, secrets: string[], mask = '***'): string {
  // Mask each covered stretch once, joining adjacent stretches. An empty secret covers nothing.
  const covered: [number, number][] = [];
  const shapes = secretSpellings(secrets);
  for (const secret of new Set(shapes)) {
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
      covered.push([at, at + secret.length]);
    }
  }
  covered.sort((a, b) => a[0] - b[0]);
  let shown = '';
  let from = 0;
  for (const [start, end] of covered) {
    if (start > from) shown += text.slice(from, start);
    if (end > from) {
      if (start > from || from === 0) shown += mask;
      from = end;
    }
  }
  return shown + text.slice(from);
}
