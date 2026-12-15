/** Every command the Store runs: it looks up follow-up commands and retries by name. */
import {
  CreateDeal, AddFolders, RemoveFolder, RestoreFolder, DeleteDeal, EditDeal, RecordIndexingProgress,
} from './deals';
import { AddUnresolved } from './addUnresolved';
import { CloseSettledQuestions } from './closeSettled';
import {
  CreateQuestion, EditQuestionField, SetQuestionStatus, SetQuestionsStatus, SetResponse, DeleteQuestion,
  RestoreQuestion, UseAsResponse, RenumberQuestion,
} from './questions';
import {
  CreateFinding, EditFinding, SetFindingStatus, ReviewFinding, DeleteFinding, RestoreFinding, RestoreFindingSnapshot,
  Reassess, ApplyReassessment, AttachDocumentToFinding,
} from './findings';
import { ImportQuestions, RevertImport, UndoLastImport } from './importQuestions';
import { ImportIssuesList, RevertIssuesList, RemoveIssuesList, RestoreIssuesList } from './issuesList';
import {
  KeepQaLog, MoveQaLogFile, MoveQaLogFolder, RecordQaLogExport, RestoreQaLogs, TakeFromQaLog,
  RestoreQuestionSnapshots,
} from './qaLogs';
import { RequestDraft, ApplyDraft, RecoverDrafts, DiscardDraft, AcceptDraft, RestoreQuestionSnapshot } from './drafts';
import { ResolveConflict, ReopenConflict } from './conflicts';
import { RestoreVersion } from './keptVersions';
import { AddDealItems, SetItemsOff, RegroupDealItems, BringInList, RestoreList } from './checklist';
import { ApplyItemResolution } from './itemResolution';
import { SetDealMember } from './members';
import { WriteFamilyLinks } from './familyLinks';

import { ApplyKeyInformation, RequestKeyInformation } from './keyInformation';
import { AddParties, ApplyAgentMemory, EditMemory, EditParties, RemoveParties } from './dealMemory';

export const COMMANDS = [
  CreateDeal, AddFolders, RemoveFolder, RestoreFolder, DeleteDeal, EditDeal, EditFinding, RecordIndexingProgress,
  CreateQuestion, EditQuestionField, SetQuestionStatus, SetQuestionsStatus, CloseSettledQuestions, AddUnresolved,
  SetResponse, DeleteQuestion, RestoreQuestion, RequestDraft, ApplyDraft, RecoverDrafts, DiscardDraft, AcceptDraft,
  RestoreQuestionSnapshot, CreateFinding, SetFindingStatus, ReviewFinding, DeleteFinding, RestoreFinding,
  RestoreFindingSnapshot, Reassess, ApplyReassessment, AttachDocumentToFinding, UseAsResponse, ImportQuestions,
  RevertImport, UndoLastImport, ImportIssuesList, RevertIssuesList, RemoveIssuesList, RestoreIssuesList,
  ResolveConflict, ReopenConflict, RestoreVersion, RenumberQuestion, AddDealItems, SetItemsOff, RegroupDealItems,
  ApplyItemResolution,
  BringInList, RestoreList, SetDealMember, KeepQaLog, MoveQaLogFile, MoveQaLogFolder, RecordQaLogExport,
  RestoreQaLogs,
  TakeFromQaLog, RestoreQuestionSnapshots,
  WriteFamilyLinks,
  AddParties, ApplyAgentMemory, EditMemory, EditParties, RemoveParties, ApplyKeyInformation, RequestKeyInformation,
];
