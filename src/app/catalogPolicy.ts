import type { ClientKind } from './catalog';

export type ReferenceSlot = 'deal' | 'dealId';
type Disposition = 'private' | 'desktop' | 'both';

interface EntryPolicy {
  disposition: Disposition;
  reference?: ReferenceSlot;
  loadRecords?: true | 'checklistEdit';
  writeAction?: true;
}

function policyEntries(entry: EntryPolicy, names: string[]): [string, EntryPolicy][] {
  return names.map((name) => [name, entry]);
}

// #1739: Keep the registrations visible for coverage and reject duplicates before they can shadow a policy.
export const catalogPolicy: readonly (readonly [string, EntryPolicy])[] = [
  // #1739: Follow-ups, inverses, private provenance, and Undo controls stay on their existing Store paths.
  ...policyEntries({ disposition: 'private', reference: 'dealId' }, [
    'ApplyDraft', 'ApplyReassessment', 'RecoverDrafts', 'RecordIndexingProgress', 'RecordQaLogExport', 'RestoreFolder',
    'RestoreFindingSnapshot', 'RestoreQuestionSnapshot', 'RestoreQuestionSnapshots', 'RestoreQaLogs',
    'RestoreQaVersion', 'RestoreIssuesList', 'ReopenConflict', 'RevertIssuesList', 'RevertImport', 'UndoLastImport',
    'ChooseQaVersion', 'TakeFromQaLog',
  ]),
  ...policyEntries({ disposition: 'private' }, ['RestoreList', 'UndoChecklistImport']),

  // #1739: Confirmation and file workflows stay on the trusted desktop until the host owns those interactions.
  ...policyEntries({ disposition: 'desktop' }, [
    'CreateDeal', 'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport',
  ]),
  ...policyEntries({ disposition: 'desktop', reference: 'dealId' }, [
    'RemoveFolder', 'DeleteDeal', 'SetDealMember', 'AddFolders', 'KeepQaLog', 'SetQaLogFolder',
    'ExportQuestions', 'ExportFindings', 'MakeDealMemo', 'ReadCitedPage', 'PreviewQaImport', 'PreviewIssuesList',
  ]),
  ...policyEntries({ disposition: 'desktop', reference: 'dealId', loadRecords: 'checklistEdit' }, ['EditDeal']),
  ...policyEntries({ disposition: 'desktop', writeAction: true }, ['ApplyChecklistImport']),
  ...policyEntries({ disposition: 'desktop', reference: 'dealId', writeAction: true }, [
    'DraftAll', 'KeepImportedLog', 'UpdateQaLog', 'ApplyQaImport', 'ApplyIssuesList',
  ]),
  ...policyEntries({ disposition: 'desktop', reference: 'dealId', loadRecords: true }, [
    'DeleteQuestion', 'DeleteFinding', 'RemoveIssuesList', 'UseAsResponse', 'AcceptDraft',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'dealId', loadRecords: true }, [
    'EditFinding', 'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus',
    'CloseSettledQuestions', 'AddUnresolved', 'SetResponse', 'RestoreQuestion', 'RequestDraft', 'DiscardDraft',
    'SetFindingStatus', 'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding', 'ImportQuestions',
    'ImportIssuesList', 'ResolveConflict', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems', 'SetItemsOff',
    'RegroupDealItems',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'dealId' }, [
    'CreateFinding', 'DealBrief', 'OpenGaps', 'ChecklistStanding', 'Ask', 'CheckAnswer',
    'IndexingProgress', 'SearchDeal', 'PreviewUnresolved',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'dealId', writeAction: true }, [
    'CheckEverything', 'RequestQuestionDraft', 'IndexDeal', 'LookForNewDocuments', 'ApplyUnresolved',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'deal' }, [
    'GetDeal', 'ListQuestions', 'GetQuestion', 'ListFindings', 'GetFinding', 'ListChecklistItems', 'GetChecklistItem',
    'ListDocuments', 'GetDocument',
  ]),
  ...policyEntries({ disposition: 'both' }, ['BringInList', 'ListDeals']),
];
const policy = new Map(catalogPolicy);
if (policy.size !== catalogPolicy.length) throw new Error('Duplicate catalog policy registration');

export function admittedPolicy(name: string, client: ClientKind): EntryPolicy | undefined {
  const entry = policy.get(name);
  if (entry?.disposition === 'both' || (entry?.disposition === 'desktop' && client === 'desktop')) return entry;
}
