/** Every action in the catalog. */
import { Ask } from './ask';
import { AttachSelectedFile } from './attachSelectedFile';
import { CheckAnswer } from './checkAnswer';
import { CheckSuggestion } from './checkSuggestion';
import { DismissSuggestion } from './dismissSuggestion';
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
import { PreviewCloseSettledQuestions, PreviewUndoLastImport } from './qaMaintenance';
import { GetDeal, ListDeals } from './readDeals';
import { RankDocuments } from './rankDocuments';
import { ListFamilies } from './readFamilies';
import { GetDocument, ListDocuments } from './readDocuments';
import { GetFinding, ListFindings } from './readFindings';
import { GetChecklistItem, ListChecklistItems } from './readItems';
import { GetQuestion, ListQuestions } from './readQuestions';
import { ReadCitedPage } from './readCitedPage';
import { ReadDocumentFile } from './readDocumentFile';
import { ReadSheet } from './readSheet';
import { ReadSuggestions } from './readSuggestions';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { SearchDeal } from './searchDeal';
import { LocateDealFolder, MissingFolders, UseLocatedFolders } from './locateFolders';
import { ScanDealFolder } from './scanDealFolder';
import { ApplyUnresolved, PreviewUnresolved } from './unresolved';
import { MarkQuestionsSeen } from './markQuestionsSeen';
import { QaLogStatus } from './qaLogStatus';
import { PlaceKeptEdit } from './qaLogPlacement';
import { SetQaLogFolder } from './setQaLogFolder';
import { RetryQaLog } from './retryQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer,
  CheckSuggestion, DismissSuggestion, RequestQuestionDraft, DraftAll, ListDeals, GetDeal, ListQuestions, GetQuestion,
  ListFindings, GetFinding, ListChecklistItems, GetChecklistItem, ListDocuments, GetDocument, RankDocuments,
  LinkDocuments, UnlinkDocuments, SetCurrentDraft, ListFamilies,
  ReadDocumentFile, ReadSheet, AttachSelectedFile,
  ReadCitedPage, ReadSuggestions, IndexingProgress, IndexDeal, LookForNewDocuments, SearchDeal, ScanDealFolder,
  MissingFolders, LocateDealFolder, UseLocatedFolders,
  PreviewQaImport, ApplyQaImport, PreviewCloseSettledQuestions, PreviewUndoLastImport,
  PreviewIssuesList, ApplyIssuesList, PreviewChecklistImport, ApplyChecklistImport,
  ReadChecklistImport, ReviewChecklistImport, UndoChecklistImport, PreviewUnresolved, ApplyUnresolved,
  ExportQuestions, ExportFindings, KeepImportedLog, RetryQaLog, MarkQuestionsSeen,
  QaLogStatus, PlaceKeptEdit, SetQaLogFolder,
];
