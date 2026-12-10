/** Compare what the Q&A log shows before recording an import edit. */
import { plainCited } from '../../domain/citedValue';
import { sameQuestionExceptRepeatedCells } from '../../domain/importedCells';
import type { Question } from '../../domain/model';
import type { AuditDraft } from '../command';

export function noteImportEdit(
  existing: Question, proposed: Question, noted: Set<string>, audit: AuditDraft[],
): boolean {
  if (sameQuestionExceptRepeatedCells(
    { ...existing, response: plainCited(existing.response) }, { ...proposed, response: plainCited(proposed.response) },
  )) return false;
  if (!noted.has(proposed.id)) {
    noted.add(proposed.id);
    audit.push({ kind: 'edited', recordId: proposed.id, dealId: proposed.dealId, text: 'Updated by import' });
  }
  return true;
}
