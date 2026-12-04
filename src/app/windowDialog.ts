import type { DealId, QuestionId } from '../domain/model';
import type { KeptLogDialog } from './windowKeptLog';
import type { UndoImportDialog } from './windowUndoImport';

export type WindowDialog = null
  | { kind: 'importQa' | 'exportQa' | 'exportFindings' | 'deleted' | 'importIssues'
      | 'closeSettled' | 'addUnresolved'; dealId: DealId }
  | { kind: 'resolveQa'; dealId: DealId; questionId: QuestionId }
  | KeptLogDialog
  | UndoImportDialog;
