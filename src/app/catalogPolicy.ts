export type ReferenceSlot = 'deal' | 'dealId';
type Disposition = 'private' | 'public';

interface EntryPolicy {
  disposition: Disposition;
  reference?: ReferenceSlot;
  loadRecords?: true | 'checklistEdit';
  writeAction?: true;
  /** The public entry that runs this Store command, so a retry of its operation stays public (#1739). */
  wrappedBy?: string;
  /** Off keeps the command out of the MCP server; absent means on (#1739). */
  mcp?: false;
}

function policyEntries(entry: EntryPolicy, names: string[]): [string, EntryPolicy][] {
  return names.map((name) => [name, entry]);
}

// #1739: Keep the registrations visible for coverage and reject duplicates before they can shadow a policy.
const catalogPolicy: readonly (readonly [string, EntryPolicy])[] = [
  // #1739: Follow-ups, inverses, private provenance, and Undo controls stay on their existing Store paths.
  ...policyEntries({ disposition: 'private', reference: 'dealId' }, [
    'ApplyAgentMemory', 'ApplyDraft', 'ApplyReassessment', 'RecoverDrafts', 'RecordIndexingProgress',
    'RecordQaLogExport',
    'RestoreFindingSnapshot', 'RestoreQuestionSnapshot', 'RestoreQuestionSnapshots', 'RestoreQaLogs', 'MoveQaLogFolder',
    'MoveQaLogFile',
    'RestoreIssuesList', 'ReopenConflict', 'RevertIssuesList', 'RevertImport',
    'TakeFromQaLog', 'ImportQuestions', 'ImportIssuesList', 'KeepQaLog', 'WriteFamilyLinks',
  ]),
  ...policyEntries({ disposition: 'private' }, ['RestoreList']),

  // #1739: Each raw write stays private. Its public wrapper allows retry of the resulting operation.
  ...policyEntries(
    { disposition: 'private', wrappedBy: 'RequestQuestionDraft' },
    ['RequestDraft'],
  ),
  ...policyEntries({ disposition: 'private', wrappedBy: 'ApplyUnresolved' },
    ['AddUnresolved']),
  ...policyEntries({ disposition: 'private', wrappedBy: 'MarkItems' }, ['ApplyItemResolution']),
  ...policyEntries({ disposition: 'private', wrappedBy: 'LookUpKeyInformation' },
    ['RequestKeyInformation', 'ApplyKeyInformation']),

  // #1739: The host guards these public workflows.
  ...policyEntries({ disposition: 'public' }, ['CreateDeal']),
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, [
    'RemoveFolder', 'DeleteDeal', 'SetDealMember', 'RemoveParties',
  ]),
  ...policyEntries(
    { disposition: 'public', reference: 'dealId', writeAction: true }, ['DraftAll'],
  ),
  ...policyEntries(
    { disposition: 'public', reference: 'dealId' }, ['StopDraftAll'],
  ),
  ...policyEntries({
    disposition: 'public', reference: 'dealId', writeAction: true, mcp: false,
  }, ['Chat', 'AttachChatFile']),
  ...policyEntries({ disposition: 'public' }, ['Undo', 'DiscardOperation']),

  ...policyEntries({ disposition: 'public', writeAction: true }, ['Retry']),
  ...policyEntries({ disposition: 'public' }, ['DismissNotice', 'RunNotice']),
  ...policyEntries({ disposition: 'public', mcp: false }, ['KeepText', 'ReadKeptText', 'DiscardKeptText']),

  ...policyEntries({ disposition: 'public' }, [
    'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport',
  ]),
  ...policyEntries({ disposition: 'public', writeAction: true }, ['ApplyChecklistImport']),
  ...policyEntries({ disposition: 'public' }, ['UndoChecklistImport']),


  ...policyEntries(
    { disposition: 'public', reference: 'dealId', loadRecords: 'checklistEdit' },
    ['EditDeal'],
  ),
  ...policyEntries({ disposition: 'public', reference: 'dealId', loadRecords: true }, [
    'DeleteQuestion', 'DeleteFinding', 'UseAsResponse', 'AcceptDraft',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, [
    'PreviewIssuesList', 'PreviewQaImport', 'PreviewUndoLastImport', 'PreviewCloseSettledQuestions',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, ['MarkQuestionsSeen']),
  ...policyEntries({ disposition: 'public', reference: 'dealId', writeAction: true }, [
    'ApplyIssuesList', 'ApplyQaImport', 'RetryQaLog', 'SetQaLogFolder', 'KeepImportedLog', 'PlaceKeptEdit',
    'UseLocatedFolders',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'dealId', writeAction: true }, ['AttachSelectedFile']),
  ...policyEntries({ disposition: 'public', reference: 'dealId', loadRecords: true }, [
    'EditFinding', 'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus',
    'CloseSettledQuestions', 'UndoLastImport', 'SetResponse', 'RestoreQuestion',
    'DiscardDraft',
    'SetFindingStatus', 'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding',
    'RemoveIssuesList', 'ResolveConflict', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems', 'SetItemsOff',
    'RegroupDealItems',
  ]),
  // #1739: A conversation command is off for the MCP server.
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, [
    'CreateFinding', 'DealBrief', 'OpenGaps', 'ChecklistStanding', 'CheckAnswer',
    'IndexingProgress', 'SearchDeal', 'PreviewUnresolved', 'AddFolders', 'RestoreFolder',
    'MissingFolders', 'LocateDealFolder',
    'ReadDocumentFile', 'ReadSheet', 'ScanDealFolder', 'ExportQuestions',
    'MakeDealMemo',
    'AddParties', 'EditMemory', 'EditParties',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, ['RetryUnresolved']),
  ...policyEntries({ disposition: 'public', reference: 'dealId' }, ['ReadCitedPage', 'Usage']),
  ...policyEntries({ disposition: 'public', reference: 'dealId', writeAction: true }, [
    'CheckEverything', 'CheckNewDocuments', 'RequestQuestionDraft', 'IndexDeal', 'LookForNewDocuments',
    'ApplyUnresolved', 'LookUpKeyInformation', 'MarkItems',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'deal' }, [
    'QaLogStatus', 'GetDeal', 'ReadMemory', 'ListQuestions', 'GetQuestion', 'ListFindings', 'GetFinding',
    'ListChecklistItems', 'GetChecklistItem', 'ListOfferedItems',
    'ListDocuments', 'GetDocument', 'RankDocuments', 'ListFamilies', 'History',
    'Conflicts', 'Deleted', 'DealStatus',
  ]),
  ...policyEntries({ disposition: 'public', reference: 'deal', mcp: false }, ['Chats']),
  ...policyEntries({ disposition: 'public', reference: 'deal', writeAction: true }, [
    'LinkDocuments', 'UnlinkDocuments', 'SetCurrentDraft',
  ]),
  ...policyEntries({ disposition: 'public', writeAction: true }, [
    'CheckSuggestion', 'DismissSuggestion',
  ]),
  ...policyEntries({ disposition: 'public' }, [
    'ExportItems', 'BringInList', 'ListDeals', 'ListAvailableDeals', 'ReadSuggestions', 'AppStatus',
    'SearchAllDeals', 'ListFailures', 'Calls',
  ]),
  // #1739: A pasted key and a folder switch stay off the MCP server; the default model is a harmless read and set.
  ...policyEntries({ disposition: 'public', mcp: false }, ['SignIn', 'TeamFolder', 'StopHost']),
  ...policyEntries({ disposition: 'public' }, ['Model']),
];
const policy = new Map(catalogPolicy);
if (policy.size !== catalogPolicy.length) throw new Error('Duplicate catalog policy registration');

/** Whether the MCP server may offer the command: on unless its policy turns it off (#1739). */
export function mcpEnabled(name: string): boolean {
  const entry = policy.get(name);
  return entry?.disposition === 'public' && entry.mcp !== false;
}

/** Whether an outside caller may retry an operation of this command: it is public, or a public entry wraps it. */
export function publicRetry(command: string): boolean {
  const wrapper = policy.get(command)?.wrappedBy;
  return hostedPolicy(command) !== undefined || (wrapper !== undefined && hostedPolicy(wrapper) !== undefined);
}

export function hostedPolicy(name: string): EntryPolicy | undefined {
  const entry = policy.get(name);
  if (entry?.disposition === 'public') return entry;
}
