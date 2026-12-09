import { ok } from '../domain/result';
import type { DocumentService } from '../ports';
import { settled } from './settled';

export async function documentCounts(docs: DocumentService, dealId: string) {
  if (!docs.list) return ok(undefined);
  const listed = await settled(() => docs.list!(dealId));
  if (!listed.ok) return listed;
  const counts = { read: 0, unreadable: 0, undescribed: 0, notHere: 0 };
  for (const { state } of listed.value) {
    if (!state) continue;
    if (state.present) counts[state.read.kind]++;
    else counts.notHere++;
  }
  return ok(counts);
}
