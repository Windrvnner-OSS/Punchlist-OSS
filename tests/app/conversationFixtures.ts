import { startAttachments } from '../../src/app/attachments';
import { queueConversation } from '../../src/app/conversationIntake';
import { convKey, type Scope } from '../../src/app/conversationScope';
import type { Attachment } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { commitFinding } from '../../src/app/windowFindingSave';

export function attachFiles(store: Store, target: Parameters<typeof startAttachments>[1], files: File[]) {
  startAttachments(store, target, files);
}

export const addToSources = (store: Store, dealId: string, findingId: string, file: { doc: string; docId: string }) =>
  commitFinding(store, { name: 'AttachDocumentToFinding', input: { dealId, findingId, ...file } });

export async function ask(store: Store, scope: Scope, text: string) {
  const key = convKey(scope);
  const chips = store.get().ui.attachments.filter((chip): chip is Attachment & { doc: string; docId: string } =>
    chip.conv === key && chip.state === 'done' && !!chip.doc && !!chip.docId);
  const attachments = chips.map(({ doc, docId }) => ({ doc, docId }));
  const sent = new Set<Attachment>(chips);
  const result = await queueConversation(store, { scope, text, attachments }, true);
  if (!result.ok) return;
  store.ui((ui) => ({ attachments: ui.attachments.filter((chip) => !sent.has(chip)) }));
  await result.value.done;
}
