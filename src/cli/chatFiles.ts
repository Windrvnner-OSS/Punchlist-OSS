import type { ActionOutcome, CatalogRequest } from '../app/dispatchCatalog';
import { fail, invalid, ok, type Result } from '../domain/result';
import type { CatalogClient } from './main';
import { stageFileAtPath } from '../host/stageFile';

/** What `AttachChatFile` returns for one file: the pair `Chat` takes back as an attachment. */
interface Attachment { doc: string; docId: string }

const SCOPE = ['dealId', 'allDeals', 'question', 'finding'];

/** The part of a chat request that says where its files live: its deal, or Home, and any question or finding. */
function scopeOf(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([name]) => SCOPE.includes(name)));
}

/** Keep only attachment references in a malformed reply, never staged bytes or grants (#2039). */
function attachmentOf(outcome: ActionOutcome, path: string, scope: Record<string, unknown>): Result<Attachment> {
  const data = outcome.kind === 'action' ? outcome.data as Partial<Attachment> | undefined : undefined;
  const doc = typeof data?.doc === 'string' ? data.doc : undefined;
  const docId = typeof data?.docId === 'string' ? data.docId : undefined;
  if (doc && docId) return ok({ doc, docId });
  const detail = { ...scope, path, doc, docId };
  return fail({ ...invalid('A file did not attach'), ...detail });
}

/**
 * Decision (#1739): `ask -f <file>` stages each file and calls `AttachChatFile` once per file, then sends all the
 * returned references with one `Chat` request (docs/architecture.md).
 */
export async function chatWithFiles(
  client: CatalogClient, request: CatalogRequest, files: readonly string[],
): Promise<Result<CatalogRequest>> {
  const input = request.input as Record<string, unknown>;
  const attachments: Attachment[] = Array.isArray(input.attachments) ? [...(input.attachments as Attachment[])] : [];
  const scope = scopeOf(input);
  for (const file of files) {
    const staged = await stageFileAtPath({ catalog: client }, file);
    if (!staged.ok) return staged;
    const { fileGrant } = staged.value;
    const attached = await client.dispatch({ name: 'AttachChatFile', input: scope, fileGrant });
    if (!attached.ok) return attached;
    const attachment = attachmentOf(attached.value, file, scope);
    if (!attachment.ok) return attachment;
    attachments.push(attachment.value);
  }
  return ok({ ...request, input: { ...input, attachments } });
}
