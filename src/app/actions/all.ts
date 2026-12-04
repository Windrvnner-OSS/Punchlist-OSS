/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport } from './checklistImport';
import { ReadChecklistImport } from './checklistRead';
import { ReviewChecklistImport } from './checklistReview';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { DraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { IndexDeal } from './indexDeal';
import { IndexingProgress } from './indexingProgress';
import { LookForNewDocuments } from './lookForNewDocuments';
import { ApplyIssuesList, PreviewIssuesList } from './issuesList';
import { ExportFindings } from './exportFindings';
import { ExportQuestions } from './exportQuestions';
import { LinkDocuments, SetCurrentDraft, UnlinkDocuments } from './familyLinks';
import { KeepImportedLog } from './keepImportedLog';
import { OpenGaps } from './openGaps';
import { ApplyQaImport, PreviewQaImport } from './qaImport';
import { GetDeal, ListDeals } from './readDeals';
import { ListFamilies } from './readFamilies';
import { GetDocument, ListDocuments } from './readDocuments';
import { GetFinding, ListFindings } from './readFindings';
import { GetChecklistItem, ListChecklistItems } from './readItems';
import { GetQuestion, ListQuestions } from './readQuestions';
import { ReadCitedPage } from './readCitedPage';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { SearchDeal } from './searchDeal';
import { ApplyUnresolved, PreviewUnresolved } from './unresolved';
import { UpdateQaLog } from './updateQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  RequestQuestionDraft, DraftAll, ListDeals, GetDeal, ListQuestions, GetQuestion,
  ListFindings, GetFinding, ListChecklistItems, GetChecklistItem, ListDocuments, GetDocument,
  LinkDocuments, UnlinkDocuments, SetCurrentDraft, ListFamilies,
  ReadCitedPage, IndexingProgress, IndexDeal, LookForNewDocuments, SearchDeal,
  PreviewQaImport, ApplyQaImport, PreviewIssuesList, ApplyIssuesList, PreviewChecklistImport, ApplyChecklistImport,
  ReadChecklistImport, ReviewChecklistImport, UndoChecklistImport, PreviewUnresolved, ApplyUnresolved,
  ExportQuestions, ExportFindings, KeepImportedLog, UpdateQaLog];
