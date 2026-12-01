/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ApplyChecklistImport, PreviewChecklistImport } from './checklistImport';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { DraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { ApplyIssuesList, PreviewIssuesList } from './issuesList';
import { OpenGaps } from './openGaps';
import { ApplyQaImport, PreviewQaImport } from './qaImport';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { ApplyUnresolved, PreviewUnresolved } from './unresolved';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, PreviewQaImport, ApplyQaImport,
  PreviewIssuesList, ApplyIssuesList, PreviewChecklistImport, ApplyChecklistImport,
  PreviewUnresolved, ApplyUnresolved];
