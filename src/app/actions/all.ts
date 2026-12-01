/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { DraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { IndexDeal } from './indexDeal';
import { IndexingProgress } from './indexingProgress';
import { LookForNewDocuments } from './lookForNewDocuments';
import { ExportFindings } from './exportFindings';
import { ExportQuestions } from './exportQuestions';
import { OpenGaps } from './openGaps';
import { GetDeal, ListDeals } from './readDeals';
import { GetDocument, ListDocuments } from './readDocuments';
import { GetFinding, ListFindings } from './readFindings';
import { GetChecklistItem, ListChecklistItems } from './readItems';
import { GetQuestion, ListQuestions } from './readQuestions';
import { ReadCitedPage } from './readCitedPage';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { SearchDeal } from './searchDeal';
import { UpdateQaLog } from './updateQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, ListDeals, GetDeal, ListQuestions, GetQuestion,
  ListFindings, GetFinding, ListChecklistItems, GetChecklistItem, ListDocuments, GetDocument,
  ReadCitedPage, IndexingProgress, IndexDeal, LookForNewDocuments, SearchDeal,
  ExportQuestions, ExportFindings, UpdateQaLog];
