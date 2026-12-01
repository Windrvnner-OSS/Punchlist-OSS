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
import { OpenGaps } from './openGaps';
import { ReadCitedPage } from './readCitedPage';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { SearchDeal } from './searchDeal';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, ReadCitedPage, IndexingProgress, IndexDeal,
  LookForNewDocuments, SearchDeal];
