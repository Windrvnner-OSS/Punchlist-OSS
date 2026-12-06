/**
 * What a person types for each command: one table, next to the policy list (#1739). A typed name maps to a catalog
 * entry, a documented group of entries, or a CLI-local command. Nouns work as singular or plural. The plural is
 * the name `--help` shows and the singular is its alias. Names are at most two words.
 */
export type TypedName = {
  name: string;
  aliases: readonly string[];
  /** The catalog entries the name runs, or none for a CLI-local command. */
  entries: readonly string[];
  /** Flags a spelling presets, such as `reopen findings` setting the status (the spelling to the flag it sets). */
  flags?: Readonly<Record<string, string>>;
  /** Which entry a call runs, when the row names several: the first pick whose `when` fits (see `entryFor`). */
  by?: readonly Pick[];
  /** Some entry is not public yet (or does not exist yet); the step that opens it removes this mark. */
  planned?: true;
};

/** What a call looks like to the table: the record ids typed and the flags given (without dashes). */
export type Use = { ids: 'none' | 'one' | 'many'; flags: readonly string[] };

/** One entry a row can run. `when.ids` is the count of record ids typed, `flag` a flag that must be given. */
type Pick = { entry: string; when?: { ids?: 'some' | 'none' | 'one' | 'many'; flag?: string } };

const idsFit = (want: NonNullable<Pick['when']>['ids'], have: Use['ids']) =>
  want === undefined || want === have || (want === 'some' && have !== 'none');

/**
 * The entry a call runs: the first pick that fits, else the row's single entry. Nothing is returned for a row that is
 * planned or whose pick is not public yet, so a call never resolves to an entry that cannot run.
 */
export function entryFor(row: TypedName, use: Use): string | undefined {
  if (row.planned) return undefined;
  if (!row.by) return row.entries.length === 1 ? row.entries[0] : undefined;
  const fits = ({ when }: Pick) => idsFit(when?.ids, use.ids) && (!when?.flag || use.flags.includes(when.flag));
  return row.by.find(fits)?.entry;
}

const SINGULAR: Readonly<Record<string, string>> = {
  questions: 'question', findings: 'finding', deals: 'deal', docs: 'doc', items: 'item', chats: 'chat',
  folders: 'folder', sources: 'source', lists: 'list', drafts: 'draft', answers: 'answer',
  suggestions: 'suggestion', files: 'file', sheets: 'sheet', pages: 'page', families: 'family', issues: 'issue',
  conflicts: 'conflict', notices: 'notice', texts: 'text', versions: 'version', imports: 'import', edits: 'edit',
};

type Extra = { aliases?: string[]; flags?: Record<string, string>; by?: Pick[]; planned?: true };

/** A spelling with its last word made singular, when that word is a noun in the table. */
function singularOf(spelling: string): string | undefined {
  const words = spelling.split(' ');
  const noun = SINGULAR[words[words.length - 1]];
  return noun ? [...words.slice(0, -1), noun].join(' ') : undefined;
}

/** The row for a name. Every spelling (the name and the given aliases) also works with its noun singular. */
function row(name: string, entries: string[], extra: Extra = {}): TypedName {
  const spellings = [name, ...(extra.aliases ?? [])];
  const singular = spellings.flatMap((spelling) => singularOf(spelling) ?? []);
  const aliases = [...spellings.slice(1), ...singular];
  const flags = Object.entries(extra.flags ?? {}).flatMap(([spelling, flag]) =>
    [[spelling, flag], ...(singularOf(spelling) ? [[singularOf(spelling)!, flag]] : [])]);
  return {
    name, aliases, entries, ...(extra.by && { by: extra.by }),
    ...(flags.length && { flags: Object.fromEntries(flags) }),
    ...(extra.planned && { planned: true }),
  };
}

/** A record id typed after the name reads that record. */
const get = (entry: string): Pick => ({ entry, when: { ids: 'some' } });
/** `--preview` runs the preview; without it the same name applies. */
const previewThen = (preview: string, apply: string): Pick[] => [
  { entry: preview, when: { flag: 'preview' } }, { entry: apply },
];

export const TYPED_NAMES: readonly TypedName[] = [
  row('open', []),
  row('deals', ['ListDeals', 'ListAvailableDeals', 'GetDeal'], {
    by: [get('GetDeal'), { entry: 'ListAvailableDeals', when: { flag: 'available' } }, { entry: 'ListDeals' }],
  }),
  row('failures', ['ListFailures']),
  row('add deals', ['CreateDeal']),
  row('edit deals', ['EditDeal']),
  row('memory', ['ReadMemory']),
  row('look up', ['LookUpKeyInformation']),
  row('edit memory', ['EditMemory']),
  row('add parties', ['AddParties']),
  row('edit parties', ['EditParties']),
  row('remove parties', ['RemoveParties']),
  row('delete deals', ['DeleteDeal']),
  row('join deals', ['SetDealMember'], {
    aliases: ['leave deals'],
    flags: { 'join deals': '--on true', 'leave deals': '--on false' },
  }),
  // The preview takes an optional deal, so it also scans the folders of a deal about to be created.
  row('add folders', ['ScanDealFolder', 'AddFolders'], { by: previewThen('ScanDealFolder', 'AddFolders') }),
  row('folders', ['MissingFolders']),
  row('remove folders', ['RemoveFolder']),
  row('restore folders', ['RestoreFolder']),
  // `--use` applies the placements a lookup found; without it the name looks for a missing folder's local copy.
  row('locate folders', ['LocateDealFolder', 'UseLocatedFolders'], {
    by: [{ entry: 'UseLocatedFolders', when: { flag: 'use' } }, { entry: 'LocateDealFolder' }],
  }),
  row('questions', ['ListQuestions', 'GetQuestion'], { by: [get('GetQuestion'), { entry: 'ListQuestions' }] }),
  row('add questions', ['CreateQuestion']),
  row('edit questions', ['EditQuestionField']),
  row('delete questions', ['DeleteQuestion']),
  row('restore questions', ['RestoreQuestion']),
  row('mark questions', ['SetQuestionStatus', 'SetQuestionsStatus', 'MarkQuestionsSeen'], {
    by: [
      { entry: 'MarkQuestionsSeen', when: { flag: 'seen' } },
      { entry: 'SetQuestionsStatus', when: { ids: 'many' } },
      { entry: 'SetQuestionsStatus', when: { flag: 'set' } },
      { entry: 'SetQuestionStatus' },
    ],
    aliases: ['close questions', 'reopen questions'],
    flags: { 'close questions': '--status closed', 'reopen questions': '--status open' },
  }),
  row('answer questions', ['SetResponse']),
  row('renumber questions', ['RenumberQuestion']),
  row('draft questions', ['RequestQuestionDraft']),
  row('use drafts', ['AcceptDraft']),
  row('discard drafts', ['DiscardDraft']),
  row('use answers', ['UseAsResponse']),
  row('close settled', ['PreviewCloseSettledQuestions', 'CloseSettledQuestions'], {
    by: previewThen('PreviewCloseSettledQuestions', 'CloseSettledQuestions'),
  }),
  row('add unresolved', ['PreviewUnresolved', 'ApplyUnresolved'], {
    by: previewThen('PreviewUnresolved', 'ApplyUnresolved'),
  }),
  row('retry unresolved', ['RetryUnresolved']),
  row('draft all', ['DraftAll']),
  row('stop drafting', ['StopDraftAll']),
  row('findings', ['ListFindings', 'GetFinding'], { by: [get('GetFinding'), { entry: 'ListFindings' }] }),
  row('add findings', ['CreateFinding']),
  row('edit findings', ['EditFinding']),
  row('delete findings', ['DeleteFinding']),
  row('restore findings', ['RestoreFinding']),
  row('close findings', ['SetFindingStatus'], {
    aliases: ['reopen findings'],
    flags: { 'close findings': '--status closed', 'reopen findings': '--status open' },
  }),
  row('review findings', ['ReviewFinding']),
  row('refresh findings', ['Reassess']),
  row('add sources', ['AttachDocumentToFinding']),
  row('suggestions', ['ReadSuggestions']),
  row('check suggestions', ['CheckSuggestion']),
  row('dismiss suggestions', ['DismissSuggestion']),
  row('check', ['CheckEverything']),
  row('check answers', ['CheckAnswer']),
  // ChecklistStanding is read beside ListChecklistItems: it lists each item with how it stands (`--standing`).
  // `--offered` lists the firm's items a deal lacks.
  row('items', ['ListChecklistItems', 'ChecklistStanding', 'ListOfferedItems', 'GetChecklistItem'], {
    by: [
      get('GetChecklistItem'), { entry: 'ChecklistStanding', when: { flag: 'standing' } },
      { entry: 'ListOfferedItems', when: { flag: 'offered' } }, { entry: 'ListChecklistItems' },
    ],
  }),
  row('add items', ['AddDealItems']),
  row('group items', ['RegroupDealItems']),
  row('disable items', ['SetItemsOff'], {
    aliases: ['enable items'],
    flags: { 'disable items': '--off', 'enable items': '--on' },
  }),
  row('add lists', ['BringInList']),
  row('docs', ['ListDocuments', 'RankDocuments', 'GetDocument'], {
    by: [get('GetDocument'), { entry: 'RankDocuments', when: { flag: 'query' } }, { entry: 'ListDocuments' }],
  }),
  row('add docs', ['AttachSelectedFile']),
  row('link docs', ['LinkDocuments']),
  row('unlink docs', ['UnlinkDocuments']),
  row('set current', ['SetCurrentDraft']),
  row('read files', ['ReadDocumentFile']),
  row('read sheets', ['ReadSheet']),
  row('read pages', ['ReadCitedPage']),
  row('families', ['ListFamilies']),
  row('scan docs', ['LookForNewDocuments']),
  row('index', ['IndexDeal']),
  row('import questions', ['PreviewQaImport', 'ApplyQaImport'], {
    by: previewThen('PreviewQaImport', 'ApplyQaImport'),
  }),
  row('import items', [
    'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  ], {
    by: [
      { entry: 'ReadChecklistImport', when: { flag: 'read' } },
      { entry: 'ReviewChecklistImport', when: { flag: 'review' } },
      { entry: 'PreviewChecklistImport', when: { flag: 'preview' } },
      { entry: 'ApplyChecklistImport' },
    ],
  }),
  row('import issues', ['PreviewIssuesList', 'ApplyIssuesList'], {
    by: previewThen('PreviewIssuesList', 'ApplyIssuesList'),
  }),
  row('undo imports', ['PreviewUndoLastImport', 'UndoLastImport', 'UndoChecklistImport'], {
    by: [
      { entry: 'PreviewUndoLastImport', when: { flag: 'preview' } },
      { entry: 'UndoChecklistImport', when: { flag: 'checklist' } },
      { entry: 'UndoChecklistImport', when: { ids: 'some' } },
      { entry: 'UndoLastImport' },
    ],
  }),
  row('remove issues', ['RemoveIssuesList']),
  row('resolve conflicts', ['ResolveConflict']),
  row('restore versions', ['RestoreVersion']),
  row('undo', ['Undo']),
  row('retry', ['Retry']),
  row('discard', ['DiscardOperation']),
  // A notice `status` shows: its number to dismiss it, its intent id to run the action it offers.
  row('dismiss notices', ['DismissNotice']),
  row('run notices', ['RunNotice']),
  // Unsent text kept on this PC: save it under a target, read it back in full, or discard it (returned).
  row('keep text', ['KeepText']),
  row('texts', ['ReadKeptText']),
  row('discard texts', ['DiscardKeptText']),
  row('search', ['SearchDeal', 'SearchAllDeals'], {
    by: [{ entry: 'SearchAllDeals', when: { flag: 'all' } }, { entry: 'SearchDeal' }],
  }),
  row('gaps', ['OpenGaps']),
  row('brief', ['DealBrief']),
  row('ask', ['Chat']),
  // The step `ask -f` takes for each file before the one ask that sends them all.
  row('attach files', ['AttachChatFile']),
  row('chats', ['Chats']),
  row('history', ['History']),
  // A deal's status when a deal is given, else the app's; `--indexing` is the indexing progress alone.
  row('status', ['DealStatus', 'AppStatus', 'IndexingProgress'], {
    by: [
      { entry: 'IndexingProgress', when: { flag: 'indexing' } },
      { entry: 'DealStatus', when: { flag: 'deal' } }, { entry: 'AppStatus' },
    ],
  }),
  row('usage', ['Usage']),
  row('conflicts', ['Conflicts']),
  row('deleted', ['Deleted']),
  row('export items', ['ExportItems']),
  row('export questions', ['ExportQuestions']),
  row('export findings', ['ExportFindings']),
  row('memo', ['MakeDealMemo']),
  row('log', ['QaLogStatus', 'RetryQaLog', 'SetQaLogFolder', 'KeepImportedLog'], {
    by: [
      { entry: 'RetryQaLog', when: { flag: 'retry' } },
      { entry: 'SetQaLogFolder', when: { flag: 'folder' } },
      { entry: 'KeepImportedLog', when: { flag: 'adopt' } },
      { entry: 'QaLogStatus' },
    ],
  }),
  row('place edits', ['PlaceKeptEdit']),
  row('login', ['SignIn']),
  row('team', ['TeamFolder']),
  row('stop host', ['StopHost']),
  row('model', ['Model']),
];
