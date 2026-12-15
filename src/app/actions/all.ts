/** Every action in the catalog. */
import { AttachChatFile } from './attachChatFile';
import { AttachSelectedFile } from './attachSelectedFile';
import { Chat } from './chat';
import { CheckAnswer } from './checkAnswer';
import { CheckSuggestion } from './checkSuggestion';
import { DismissSuggestion } from './dismissSuggestion';
import { CheckEverything } from './checkEverything';
import { ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport } from './checklistImport';
import { ReadChecklistImport } from './checklistRead';
import { ReviewChecklistImport } from './checklistReview';
import { ChecklistStanding } from './checklistStanding';
import { MarkItems } from './markItems';
import { DealBrief } from './dealBrief';
import { DraftAll, StopDraftAll } from './draftAll';
import { MakeDealMemo } from './dealMemo';
import { IndexDeal } from './indexDeal';
import { Usage } from './usage';
import { Calls } from './calls';
import { IndexingProgress } from './indexingProgress';
import { LookUpKeyInformation } from './lookUpKeyInformation';
import { CheckNewDocuments } from './checkNewDocuments';
import { LookForNewDocuments } from './lookForNewDocuments';
import { ApplyIssuesList, PreviewIssuesList } from './issuesList';
import { ExportItems } from './exportItems';
import { ExportQuestions } from './exportQuestions';
import { LinkDocuments, SetCurrentDraft, UnlinkDocuments } from './familyLinks';
import { KeepImportedLog } from './keepImportedLog';
import { DiscardKeptText, KeepText, ReadKeptText } from './keptText';
import { Model } from './model';
import { OpenGaps } from './openGaps';
import { History } from './readAudit';
import { Conflicts, Deleted } from './readRecordVersions';
import { ApplyQaImport, PreviewQaImport } from './qaImport';
import { PreviewCloseSettledQuestions, PreviewUndoLastImport } from './qaMaintenance';
import { AppStatus, DealStatus } from './readStatus';
import { GetDeal, ListAvailableDeals, ListDeals, ReadMemory } from './readDeals';
import { ListFailures } from './readFailures';
import { SearchAllDeals } from './searchAllDeals';
import { RankDocuments } from './rankDocuments';
import { ListFamilies } from './readFamilies';
import { GetDocument, ListDocuments } from './readDocuments';
import { GetFinding, ListFindings } from './readFindings';
import { GetChecklistItem, ListChecklistItems, ListOfferedItems } from './readItems';
import { GetQuestion, ListQuestions } from './readQuestions';
import { ReadCitedPage } from './readCitedPage';
import { ReadDocumentFile } from './readDocumentFile';
import { ReadSheet } from './readSheet';
import { ReadSuggestions } from './readSuggestions';
import { Chats } from './chats';
import { RequestQuestionDraft } from './requestQuestionDraft';
import { SearchDeal } from './searchDeal';
import { SignIn } from './signIn';
import { StopHost } from './stopHost';
import { TeamFolder } from './teamFolder';
import { LocateDealFolder, MissingFolders, UseLocatedFolders } from './locateFolders';
import { ScanDealFolder } from './scanDealFolder';
import { ApplyUnresolved, PreviewUnresolved, RetryUnresolved } from './unresolved';
import { MarkQuestionsSeen } from './markQuestionsSeen';
import { QaLogStatus } from './qaLogStatus';
import { PlaceKeptEdit } from './qaLogPlacement';
import { SetQaLogFolder } from './setQaLogFolder';
import { RetryQaLog } from './retryQaLog';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, MarkItems,
  Chat, CheckAnswer,
  CheckSuggestion, DismissSuggestion, RequestQuestionDraft, DraftAll, StopDraftAll,
  ListDeals, ListAvailableDeals, GetDeal, ReadMemory, ListFailures,
  ListQuestions, GetQuestion,
  ListFindings, GetFinding, ListChecklistItems, GetChecklistItem, ListOfferedItems, ListDocuments, GetDocument,
  RankDocuments,
  LinkDocuments, UnlinkDocuments, SetCurrentDraft, ListFamilies,
  ReadDocumentFile, ReadSheet, AttachSelectedFile, AttachChatFile,
  ReadCitedPage, ReadSuggestions, Chats, History, Conflicts, Deleted, DealStatus, AppStatus, IndexingProgress, IndexDeal,
  Usage, Calls, KeepText, ReadKeptText, DiscardKeptText,
  CheckNewDocuments, LookForNewDocuments, LookUpKeyInformation, SearchDeal, SearchAllDeals,
  ScanDealFolder, MissingFolders, LocateDealFolder, UseLocatedFolders,
  PreviewQaImport, ApplyQaImport, PreviewCloseSettledQuestions, PreviewUndoLastImport,
  PreviewIssuesList, ApplyIssuesList, PreviewChecklistImport, ApplyChecklistImport,
  ReadChecklistImport, ReviewChecklistImport, UndoChecklistImport, PreviewUnresolved, RetryUnresolved, ApplyUnresolved,
  ExportItems, ExportQuestions, KeepImportedLog, RetryQaLog, MarkQuestionsSeen,
  QaLogStatus, PlaceKeptEdit, SetQaLogFolder, SignIn, TeamFolder, Model, StopHost,
];
