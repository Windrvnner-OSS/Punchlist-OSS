import { z } from 'zod';
import { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ClientKind } from '../app/catalog';
import { createCatalogSession } from '../app/dispatchCatalog';
import type { TakeIntake } from '../app/intakeFile';
import { control } from '../control';
import { fail, invalid, notFound, ok } from '../domain/result';
import { createFileGrants } from './fileGrants';
import type { FolderRuntime } from './runtime';
import type { catalogMethods } from './socketFrames';

const dispatchPayload = z.strictObject({
  name: z.string().min(1),
  input: z.json(),
  fileGrant: z.string().min(1).optional(),
  submissionId: z.string().min(1).optional(),
  // #1739: The rev a read returned for the record being edited.
  base: z.number().int().nonnegative().optional(),
});

const confirmPayload = z.strictObject({
  receipt: z.string().min(1),
  answer: ConfirmationAnswer,
});

const stagePayload = z.strictObject({
  name: z.string(),
  offset: z.number().int().nonnegative().optional(),
  last: z.boolean().optional(),
});

function stageFile(grants: ReturnType<typeof createFileGrants>, payload: unknown, bytes?: Uint8Array) {
  const parsed = stagePayload.safeParse(payload);
  if (!parsed.success || bytes === undefined) {
    grants.discardStaging();
    return fail(invalid('A file name and contents are required'));
  }
  return grants.stage({ ...parsed.data, bytes });
}

export type Request = { method: typeof catalogMethods[number]; payload: unknown; bytes?: Uint8Array };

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

/** Validate a catalog frame's payload and pass it to a session; shared by the catalog and the setup host (#1739). */
export function sessionReply(
  active: Pick<Session, 'describe' | 'dispatch' | 'confirm'>, method: Request['method'], payload: unknown,
  connection?: AbortSignal, take?: TakeIntake,
) {
  if (method === 'catalog.describe') {
    return payload === null ? ok(active.describe()) : fail(invalid('Catalog discovery takes no input'));
  }
  if (method === 'catalog.dispatch') {
    const parsed = dispatchPayload.safeParse(payload);
    return parsed.success ? active.dispatch(parsed.data, take, connection) : fail(invalid('Invalid catalog request'));
  }
  const parsed = confirmPayload.safeParse(payload);
  return parsed.success
    ? active.confirm(parsed.data.receipt, parsed.data.answer)
    : fail(invalid('Invalid confirmation request'));
}

// #1739: The desktop peer's session is scoped to that connection and one folder runtime; outside peers share one.
// A file grant belongs to the connection that staged it, so each dispatch carries its own connection's intake.
export function createCatalogPeer(kind: ClientKind, peer: AbortSignal) {
  const grants = createFileGrants();
  peer.addEventListener('abort', grants.clear, { once: true });
  let stagedRuntime: AbortSignal | undefined;

  function stage(runtime: FolderRuntime, payload: unknown, bytes?: Uint8Array) {
    if (kind === 'desktop' || peer.aborted || runtime.retired.aborted) {
      grants.discardStaging();
      return fail(notFound('Catalog entry not found'));
    }
    // A partly staged file belongs to the runtime that received its first chunk.
    if (stagedRuntime !== runtime.retired) grants.discardStaging();
    const staged = stageFile(grants, payload, bytes);
    if (staged.ok && stagedRuntime !== runtime.retired) {
      stagedRuntime?.removeEventListener('abort', grants.clear);
      stagedRuntime = runtime.retired;
      runtime.retired.addEventListener('abort', grants.clear, { once: true, signal: peer });
    }
    return staged;
  }

  const sessions = new WeakMap<FolderRuntime, Session>();

  function session(runtime: FolderRuntime) {
    if (kind === 'outside') return outsideSession(runtime);
    let active = sessions.get(runtime);
    if (!active) {
      active = createCatalogSession(runtime.store, { kind }, AbortSignal.any([peer, runtime.retired]));
      sessions.set(runtime, active);
    }
    return active;
  }

  async function reply(runtime: FolderRuntime, { method, payload, bytes }: Request) {
    if (method === 'catalog.stageFile') return stage(runtime, payload, bytes);
    if (bytes !== undefined) return fail(invalid('Catalog requests do not carry file contents'));
    const unknownGrant = () => fail(notFound('Unknown or spent file grant'));
    const take: TakeIntake | undefined = kind === 'outside'
      ? (grant) => stagedRuntime === runtime.retired ? grants.take(grant) : unknownGrant()
      : undefined;
    return sessionReply(session(runtime), method, payload, peer, take);
  }

  return reply;
}

// #1739: Correlated catalog replies use the same JSON values over inherited IPC and the local socket.
export function catalogJson(value: unknown): z.infer<ReturnType<typeof z.json>> {
  return JSON.parse(JSON.stringify(value));
}
