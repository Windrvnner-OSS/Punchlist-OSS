import { z } from 'zod';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';
import type { ClientKind } from './catalog';

export type ReferenceSlot = 'deal' | 'dealId';
type Disposition = 'private' | 'desktop' | 'both';

interface EntryPolicy {
  disposition: Disposition;
  reference?: ReferenceSlot;
  loadRecords?: true | 'checklistEdit';
  writeAction?: true;
  hosted?: true;
  // Chat commands are available on the host, not the legacy in-process catalogs (#1739).
  hostedOnly?: true;
  windowFallback?: true;
  /** The public entry that runs this in-process command, so a retry of its operation stays public (#1739). */
  wrappedBy?: string;
  /** Off keeps the command out of the MCP server; absent means on (#1739). */
  mcp?: false;
}

function policyEntries(entry: EntryPolicy, names: string[]): [string, EntryPolicy][] {
  return names.map((name) => [name, entry]);
}

// #1739: Keep the registrations visible for coverage and reject duplicates before they can shadow a policy.
export const catalogPolicy: readonly (readonly [string, EntryPolicy])[] = [
  // #1739: Follow-ups, inverses, private provenance, and Undo controls stay on their existing Store paths.
  ...policyEntries({ disposition: 'private', reference: 'dealId' }, [
    'ApplyDraft', 'ApplyReassessment', 'RecoverDrafts', 'RecordIndexingProgress', 'RecordQaLogExport',
    'RestoreFindingSnapshot', 'RestoreQuestionSnapshot', 'RestoreQuestionSnapshots', 'RestoreQaLogs', 'MoveQaLogFolder',
    'RestoreIssuesList', 'ReopenConflict', 'RevertIssuesList', 'RevertImport',
    'TakeFromQaLog', 'ImportQuestions', 'ImportIssuesList', 'WriteFamilyLinks',
  ]),
  ...policyEntries({ disposition: 'private' }, ['RestoreList']),

  // #1739: Each is the raw write behind one public entry (the name a caller types), so it stays in-process only.
  ...policyEntries(
    { disposition: 'desktop', reference: 'dealId', loadRecords: true, wrappedBy: 'RequestQuestionDraft' },
    ['RequestDraft'],
  ),
  ...policyEntries({ disposition: 'desktop', reference: 'dealId', loadRecords: true, wrappedBy: 'ApplyUnresolved' },
    ['AddUnresolved']),

  // #1739: These operations share the same guarded policy across the two host transports.
  ...policyEntries({ disposition: 'desktop', hosted: true }, ['CreateDeal']),
  ...policyEntries({ disposition: 'desktop', hosted: true, reference: 'dealId' }, [
    'RemoveFolder', 'DeleteDeal', 'SetDealMember',
  ]),
  ...policyEntries({ disposition: 'desktop', hosted: true, reference: 'dealId', writeAction: true }, ['DraftAll']),
  ...policyEntries(
    { disposition: 'desktop', hosted: true, reference: 'dealId', windowFallback: true }, ['StopDraftAll'],
  ),
  ...policyEntries({
    disposition: 'desktop', hosted: true, reference: 'dealId', writeAction: true, hostedOnly: true, mcp: false,
  }, ['Chat', 'AttachChatFile']),
  ...policyEntries({ disposition: 'both', hosted: true, windowFallback: true }, ['Undo', 'DiscardOperation']),

  ...policyEntries({ disposition: 'both', hosted: true, writeAction: true, windowFallback: true }, ['Retry']),

  ...policyEntries({ disposition: 'both' }, [
    'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport',
  ]),
  ...policyEntries({ disposition: 'both', writeAction: true }, ['ApplyChecklistImport']),
  ...policyEntries({ disposition: 'both', hosted: true }, ['UndoChecklistImport']),

  // #1739: The remaining file workflows stay on the in-process path until selected-file intake is available.
  ...policyEntries({ disposition: 'desktop', reference: 'dealId' }, [
    'KeepQaLog',
  ]),
  ...policyEntries({ disposition: 'desktop', hosted: true, reference: 'dealId', loadRecords: 'checklistEdit' }, [
    'EditDeal',
  ]),
  ...policyEntries({ disposition: 'desktop', hosted: true, reference: 'dealId', loadRecords: true }, [
    'DeleteQuestion', 'DeleteFinding', 'UseAsResponse', 'AcceptDraft',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'dealId' }, [
    'PreviewIssuesList', 'PreviewQaImport', 'PreviewUndoLastImport', 'PreviewCloseSettledQuestions',
  ]),
  // #1739: The question screen marks a question seen in its window without a dedicated route.
  ...policyEntries({ disposition: 'both', reference: 'dealId', windowFallback: true }, ['MarkQuestionsSeen']),
  ...policyEntries({ disposition: 'both', reference: 'dealId', writeAction: true }, [
    'ApplyIssuesList', 'ApplyQaImport', 'RetryQaLog', 'SetQaLogFolder', 'KeepImportedLog', 'PlaceKeptEdit',
    'UseLocatedFolders',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'dealId', writeAction: true }, ['AttachSelectedFile']),
  ...policyEntries({ disposition: 'both', reference: 'dealId', loadRecords: true }, [
    'EditFinding', 'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus',
    'CloseSettledQuestions', 'UndoLastImport', 'SetResponse', 'RestoreQuestion',
    'DiscardDraft',
    'SetFindingStatus', 'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding',
    'RemoveIssuesList', 'ResolveConflict', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems', 'SetItemsOff',
    'RegroupDealItems',
  ]),
  // #1739: A conversation command is off for the MCP server.
  ...policyEntries({ disposition: 'both', reference: 'dealId' }, [
    'CreateFinding', 'DealBrief', 'OpenGaps', 'ChecklistStanding', 'CheckAnswer',
    'IndexingProgress', 'SearchDeal', 'PreviewUnresolved', 'AddFolders', 'RestoreFolder',
    'MissingFolders', 'LocateDealFolder',
    'ReadDocumentFile', 'ReadSheet', 'ScanDealFolder', 'ExportQuestions', 'ExportFindings',
    'MakeDealMemo',
  ]),
  // #1739: The window retries unphrased points through the same public command.
  ...policyEntries({ disposition: 'both', reference: 'dealId', windowFallback: true }, ['RetryUnresolved']),
  // #1739: The window reads a cited page through the same public command.
  ...policyEntries({ disposition: 'both', reference: 'dealId', windowFallback: true }, ['ReadCitedPage']),
  ...policyEntries({ disposition: 'both', reference: 'dealId', writeAction: true }, [
    'CheckEverything', 'RequestQuestionDraft', 'IndexDeal', 'LookForNewDocuments', 'ApplyUnresolved',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'deal' }, [
    'QaLogStatus', 'GetDeal', 'ListQuestions', 'GetQuestion', 'ListFindings', 'GetFinding',
    'ListChecklistItems', 'GetChecklistItem', 'ListOfferedItems',
    'ListDocuments', 'GetDocument', 'RankDocuments', 'ListFamilies', 'History',
    'Conflicts', 'Deleted', 'DealStatus',
  ]),
  ...policyEntries({ disposition: 'both', reference: 'deal', hostedOnly: true, mcp: false }, ['Chats']),
  ...policyEntries({ disposition: 'both', reference: 'deal', writeAction: true }, [
    'LinkDocuments', 'UnlinkDocuments', 'SetCurrentDraft',
  ]),
  // #1739: These hosted actions can also run in a window without a dedicated route.
  ...policyEntries({ disposition: 'both', writeAction: true, windowFallback: true }, [
    'CheckSuggestion', 'DismissSuggestion',
  ]),
  ...policyEntries({ disposition: 'both' }, [
    'ExportItems', 'BringInList', 'ListDeals', 'ListAvailableDeals', 'ReadSuggestions', 'AppStatus',
    'SearchAllDeals', 'Usage',
  ]),
  // #1739: A pasted key and a folder switch stay off the MCP server; the default model is a harmless read and set.
  ...policyEntries({ disposition: 'both', windowFallback: true, mcp: false }, ['SignIn', 'TeamFolder']),
  ...policyEntries({ disposition: 'both', windowFallback: true }, ['Model']),
];
const policy = new Map(catalogPolicy);
if (policy.size !== catalogPolicy.length) throw new Error('Duplicate catalog policy registration');

export function admittedPolicy(name: string, client: ClientKind): EntryPolicy | undefined {
  const entry = policy.get(name);
  if (entry?.hostedOnly) return undefined;
  if (entry?.disposition === 'both' || (entry?.disposition === 'desktop' && client === 'desktop')) return entry;
}

/** Whether the MCP server may offer the command: on unless its policy turns it off (#1739). */
export function mcpEnabled(name: string): boolean {
  const entry = policy.get(name);
  return entry !== undefined && entry.mcp !== false;
}

/** Whether an outside caller may retry an operation of this command: it is public, or a public entry wraps it. */
export function publicRetry(command: string): boolean {
  const wrapper = policy.get(command)?.wrappedBy;
  return hostedPolicy(command) !== undefined || (wrapper !== undefined && hostedPolicy(wrapper) !== undefined);
}

export function hostedPolicy(name: string): EntryPolicy | undefined {
  const entry = policy.get(name);
  if (entry?.disposition === 'both' || entry?.hosted) return entry;
}

// #1739: Window authority comes from composition, never from a request.
export type CatalogScope = 'window';

export const windowActionEnvelope = z.strictObject({ name: z.string(), input: z.unknown() });

export function scopedEntry<Context, Input, Data>(
  scopes: readonly CatalogScope[],
  input: z.ZodType<Input>,
  run: (context: Context, input: Input) => Promise<Result<Data>>,
) {
  return async (scope: CatalogScope, context: Context, value: unknown): Promise<Result<{
    kind: 'action';
    data: Data;
  }>> => {
    if (!scopes.includes(scope)) return fail(notFound('Action is not available'));
    const parsed = input.safeParse(value);
    if (!parsed.success) return fail(invalid('Invalid local action input'));
    const result = await run(context, parsed.data);
    return result.ok ? ok({ kind: 'action', data: result.value }) : result;
  };
}
