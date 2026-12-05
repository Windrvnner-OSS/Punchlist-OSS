import { z } from 'zod';
import { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ClientKind } from '../app/catalog';
import { createCatalogSession } from '../app/dispatchCatalog';
import { fail, invalid, ok } from '../domain/result';
import type { FolderRuntime } from './runtime';
import type { catalogMethods } from './socketFrames';

const dispatchPayload = z.strictObject({
  name: z.string().min(1),
  input: z.json(),
  submissionId: z.string().min(1).optional(),
});

const confirmPayload = z.strictObject({
  receipt: z.string().min(1),
  answer: ConfirmationAnswer,
});

type Session = ReturnType<typeof createCatalogSession>;

export type Request = { method: typeof catalogMethods[number]; payload: unknown; bytes?: Uint8Array };

/** Validate a catalog frame's payload and pass it to a session; shared by the catalog and the setup host (#1739). */
export function sessionReply(
  active: Pick<Session, 'describe' | 'dispatch' | 'confirm'>, method: Request['method'], payload: unknown,
) {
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

// #1739: Transport identity supplies the client kind. A session is scoped to that connection and one folder runtime.
export function createCatalogPeer(kind: ClientKind, peer: AbortSignal) {
  const sessions = new WeakMap<FolderRuntime, ReturnType<typeof createCatalogSession>>();

  function session(runtime: FolderRuntime) {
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
    return sessionReply(session(runtime), method, payload);
  }

  return reply;
}

// #1739: Correlated catalog replies use the same JSON values over inherited IPC and the local socket.
export function catalogJson(value: unknown): z.infer<ReturnType<typeof z.json>> {
  return JSON.parse(JSON.stringify(value));
}
