import type { AgentKit, AgentQuestion, DealDoc, Sent } from './agentKit';
import type { AgentRun } from './agentRun';
import { sameDoc } from './agentBatches';
import { assertEvidenceAvailable } from './evidenceAvailability';
import type { EvidenceDocuments } from './evidenceSelection';
import { selectEvidence } from './evidenceSelection';
import type { ConfirmPresent } from './presentSources';

type ChatSource = { dealId: string; docId: string; name: string; reason?: string };

export async function explicitChatDocuments(
  docs: EvidenceDocuments & { confirmPresent?: ConfirmPresent }, dealId: string, ids: string[],
) {
  const { records, unresolved } = selectEvidence(docs, dealId, { explicit: ids, candidates: [] }, 0);
  const checked = docs.confirmPresent && records.length
    ? await docs.confirmPresent(dealId, records.map(({ docId }) => docId)) : undefined;
  const present = new Set(checked?.present);
  const losses = new Map(checked?.missing.map(({ docId, reason }) => [docId, reason]));
  const available = checked ? records.filter(({ docId }) => present.has(docId)) : records;
  const missing = [
    ...unresolved,
    ...records.filter(({ docId }) => losses.has(docId))
      .map(({ docId, name }) => ({ docId, name, reason: losses.get(docId) })),
  ];
  return { available, missing };
}

type ChatAttachments = { ready: DealDoc[]; sources: ChatSource[]; missing: string[]; unavailable: string[] };

function collectChatAttachments(
  out: ChatAttachments, dealId: string, planned: Awaited<ReturnType<AgentKit['explicitEvidence']>>,
  names: AgentQuestion['mustNames'],
) {
  for (const rec of planned.available) {
    out.ready.push({ dealId, rec });
    out.sources.push({ dealId, docId: rec.docId, name: rec.name });
  }
  for (const { docId, name, reason } of planned.missing) {
    const shown = name === docId ? names?.[docId] ?? name : name;
    out.missing.push(reason ? `${shown}: ${reason}` : shown);
    if (reason) out.unavailable.push(`${shown}: ${reason}`);
    out.sources.push({ dealId, docId, name: shown, reason });
  }
}

/** #417: Chat can answer from a subset, but tells the user which explicit files it did not read. */
export async function openChatAttachments(kit: AgentKit, question: AgentQuestion, run: AgentRun, width: number) {
  const out: ChatAttachments = { ready: [], sources: [], missing: [], unavailable: [] };
  for (const dealId of question.deals) {
    const ids = question.must[dealId] ?? [];
    if (!ids.length) continue;
    collectChatAttachments(out, dealId, await kit.explicitEvidence(dealId, ids), question.mustNames);
  }
  if (!out.ready.length) assertEvidenceAvailable(out.unavailable);
  if (out.ready.length || out.missing.length) {
    run.addToolResult('Read attached files', run.readDocs(out.ready, width, out.missing));
  }
  return out.sources;
}

export function chatTextWithOmissions(text: string, sources: ChatSource[], read: ReadonlySet<Sent>): string {
  const opened = [...read];
  const unread = sources.filter(({ dealId, docId }) => !opened.some((doc) => sameDoc(doc, {
    dealId, rec: { docId },
  })));
  if (!unread.length) return text;
  const omitted = [...new Set(unread.map(({ name, reason }) => (reason ? `${name}: ${reason}` : name)))].join('; ');
  return [text, `Explicit documents not read: ${omitted}`].filter(Boolean).join('\n\n');
}
