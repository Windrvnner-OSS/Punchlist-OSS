/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { DraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { ExportFindings } from './exportFindings';
import { ExportQuestions } from './exportQuestions';
import { KeepImportedQaLog } from './keepImportedQaLog';
import { OpenGaps } from './openGaps';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { UpdateQaLog } from './updateQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, ExportQuestions, ExportFindings, KeepImportedQaLog, UpdateQaLog];
