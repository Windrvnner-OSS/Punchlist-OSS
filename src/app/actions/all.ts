/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport } from './checklistImport';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { DraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { ApplyIssuesList, PreviewIssuesList } from './issuesList';
import { ExportFindings } from './exportFindings';
import { ExportQuestions } from './exportQuestions';
import { KeepImportedLog } from './keepImportedLog';
import { OpenGaps } from './openGaps';
import { ApplyQaImport, PreviewQaImport } from './qaImport';
import { GetDeal, ListDeals } from './readDeals';
import { GetDocument, ListDocuments } from './readDocuments';
import { GetFinding, ListFindings } from './readFindings';
import { GetChecklistItem, ListChecklistItems } from './readItems';
import { GetQuestion, ListQuestions } from './readQuestions';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { ApplyUnresolved, PreviewUnresolved } from './unresolved';
import { UpdateQaLog } from './updateQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, ListDeals, GetDeal, ListQuestions, GetQuestion,
  ListFindings, GetFinding, ListChecklistItems, GetChecklistItem, ListDocuments, GetDocument,
  PreviewQaImport, ApplyQaImport, PreviewIssuesList, ApplyIssuesList, PreviewChecklistImport, ApplyChecklistImport,
  UndoChecklistImport, PreviewUnresolved, ApplyUnresolved,
  ExportQuestions, ExportFindings, KeepImportedLog, UpdateQaLog];
