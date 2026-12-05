import { z } from 'zod';
import { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ClientKind } from '../app/catalog';
import { createCatalogSession } from '../app/dispatchCatalog';
import { control } from '../control';
import { fail, invalid, ok } from '../domain/result';
import type { FolderRuntime } from './runtime';
import type { catalogMethods } from './socketFrames';

const dispatchPayload = z.strictObject({
  name: z.string().min(1),
  input: z.json(),
  submissionId: z.string().min(1).optional(),
  // #1739: The rev a read returned for the record being edited.
  base: z.number().int().nonnegative().optional(),
});

const confirmPayload = z.strictObject({
  receipt: z.string().min(1),
  answer: ConfirmationAnswer,
});

type Request = { method: typeof catalogMethods[number]; payload: unknown; bytes?: Uint8Array };

type Session = ReturnType<typeof createCatalogSession>;

// #1739: The outside peers of one folder runtime share a session, so a confirmation receipt a command-line run was
// given can be approved by the next run, until it expires or the runtime retires.
const outsideSessions = new WeakMap<FolderRuntime, Session>();

function outsideSession(runtime: FolderRuntime): Session {
  let active = outsideSessions.get(runtime);
  if (!active) {
    const lifetimeMs = control.limits.receiptMinutes * 60_000;
    active = createCatalogSession(runtime.store, { kind: 'outside' }, runtime.retired, 'hosted', { lifetimeMs });
    outsideSessions.set(runtime, active);
  }
  return active;
}

// #1739: The desktop peer's session is scoped to that connection and one folder runtime; outside peers share one.
export function createCatalogPeer(kind: ClientKind, peer: AbortSignal) {
  const sessions = new WeakMap<FolderRuntime, Session>();

  function session(runtime: FolderRuntime) {
    if (kind === 'outside') return outsideSession(runtime);
    let active = sessions.get(runtime);
    if (!active) {
      const signal = AbortSignal.any([peer, runtime.retired]);
      active = createCatalogSession(runtime.store, { kind }, signal);
      sessions.set(runtime, active);
    }
    return active;
  }

  async function reply(runtime: FolderRuntime, { method, payload, bytes }: Request) {
    if (bytes !== undefined) return fail(invalid('Catalog requests do not carry file contents'));
    const active = session(runtime);
    if (method === 'catalog.describe') {
      return payload === null ? ok(active.describe()) : fail(invalid('Catalog discovery takes no input'));
    }
    if (method === 'catalog.dispatch') {
      const parsed = dispatchPayload.safeParse(payload);
      return parsed.success ? active.dispatch(parsed.data) : fail(invalid('Invalid catalog request'));
    }
    const parsed = confirmPayload.safeParse(payload);
    return parsed.success
      ? active.confirm(parsed.data.receipt, parsed.data.answer)
      : fail(invalid('Invalid confirmation request'));
  }

  return reply;
}

// #1739: Correlated catalog replies use the same JSON values over inherited IPC and the local socket.
export function catalogJson(value: unknown): z.infer<ReturnType<typeof z.json>> {
  return JSON.parse(JSON.stringify(value));
}
