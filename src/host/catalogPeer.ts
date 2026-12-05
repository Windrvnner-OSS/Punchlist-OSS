import { z } from 'zod';
import { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ClientKind } from '../app/catalog';
import { createCatalogSession } from '../app/dispatchCatalog';
import { fail, invalid, notFound, ok } from '../domain/result';
import { createFileGrants } from './fileGrants';
import type { FolderRuntime } from './runtime';
import type { catalogMethods } from './socketFrames';

const dispatchPayload = z.strictObject({
  name: z.string().min(1),
  input: z.json(),
  fileGrant: z.string().min(1).optional(),
  submissionId: z.string().min(1).optional(),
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

type Request = { method: typeof catalogMethods[number]; payload: unknown; bytes?: Uint8Array };

function sessionReply(active: ReturnType<typeof createCatalogSession>, method: Request['method'], payload: unknown) {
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

  const sessions = new WeakMap<FolderRuntime, ReturnType<typeof createCatalogSession>>();

  function session(runtime: FolderRuntime) {
    let active = sessions.get(runtime);
    if (!active) {
      const signal = AbortSignal.any([peer, runtime.retired]);
      const take = (grant: string) => stagedRuntime === runtime.retired
        ? grants.take(grant)
        : fail(notFound('Unknown or spent file grant'));
      active = createCatalogSession(runtime.store, { kind }, signal, 'hosted', kind === 'outside' ? take : undefined);
      sessions.set(runtime, active);
    }
    return active;
  }

  async function reply(runtime: FolderRuntime, { method, payload, bytes }: Request) {
    if (method === 'catalog.stageFile') return stage(runtime, payload, bytes);
    if (bytes !== undefined) return fail(invalid('Catalog requests do not carry file contents'));
    return sessionReply(session(runtime), method, payload);
  }

  return reply;
}

// #1739: Correlated catalog replies use the same JSON values over inherited IPC and the local socket.
export function catalogJson(value: unknown): z.infer<ReturnType<typeof z.json>> {
  return JSON.parse(JSON.stringify(value));
}
