/**
 * What a person types for each command: one table, next to the policy list (#1739). A typed name maps to one catalog
 * entry or to one documented group (a list and its get, a preview and its apply). Nouns work as singular or plural;
 * the plural is the name `--help` shows and the singular is its alias. Names are at most two words.
 */
export type TypedName = {
  name: string;
  aliases: readonly string[];
  /** The catalog entries the name runs; a group lists each of them. */
  entries: readonly string[];
  /** Flags a spelling presets, such as `reopen findings` setting the status (the spelling to the flag it sets). */
  flags?: Readonly<Record<string, string>>;
  /** Some entry is not public yet (or does not exist yet); the step that opens it removes this mark. */
  planned?: true;
};

const SINGULAR: Readonly<Record<string, string>> = {
  questions: 'question', findings: 'finding', deals: 'deal', docs: 'doc', items: 'item', chats: 'chat',
  folders: 'folder', sources: 'source', lists: 'list', drafts: 'draft', answers: 'answer',
  suggestions: 'suggestion', files: 'file', sheets: 'sheet', pages: 'page', families: 'family', issues: 'issue',
  conflicts: 'conflict', versions: 'version', imports: 'import', edits: 'edit',
};

type Extra = { aliases?: string[]; flags?: Record<string, string>; planned?: true };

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
    name, aliases, entries, ...(flags.length && { flags: Object.fromEntries(flags) }),
    ...(extra.planned && { planned: true }),
  };
}

const planned = { planned: true } as const;

export const TYPED_NAMES: readonly TypedName[] = [
  row('open', ['OpenDeal'], planned),
  row('deals', ['ListDeals', 'GetDeal']),
  row('add deals', ['CreateDeal']),
  row('edit deals', ['EditDeal']),
  row('delete deals', ['DeleteDeal']),
  row('join deals', ['SetDealMember'], { aliases: ['leave deals'] }),
  row('add folders', ['AddFolders'], planned),
  row('remove folders', ['RemoveFolder']),
  row('restore folders', ['RestoreFolder'], planned),
  row('locate folders', ['LocateDealFolder'], planned),
  row('questions', ['ListQuestions', 'GetQuestion']),
  row('add questions', ['CreateQuestion']),
  row('edit questions', ['EditQuestionField']),
  row('delete questions', ['DeleteQuestion']),
  row('restore questions', ['RestoreQuestion']),
  row('mark questions', ['SetQuestionStatus', 'SetQuestionsStatus'], {
    aliases: ['close questions', 'reopen questions'],
    flags: { 'close questions': '--status closed', 'reopen questions': '--status open' },
  }),
  row('answer questions', ['SetResponse']),
  row('renumber questions', ['RenumberQuestion']),
  row('draft questions', ['RequestQuestionDraft']),
  row('use drafts', ['AcceptDraft']),
  row('discard drafts', ['DiscardDraft']),
  row('use answers', ['UseAsResponse']),
  row('close settled', ['PreviewCloseSettledQuestions', 'CloseSettledQuestions']),
  row('add unresolved', ['PreviewUnresolved', 'ApplyUnresolved']),
  row('draft all', ['DraftAll']),
  row('stop drafting', ['StopDraftAll'], planned),
  row('findings', ['ListFindings', 'GetFinding']),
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
  // ChecklistStanding is read beside ListChecklistItems until step 3 folds its rows into the one read.
  row('items', ['ListChecklistItems', 'ChecklistStanding', 'GetChecklistItem']),
  row('add items', ['AddDealItems']),
  row('group items', ['RegroupDealItems']),
  row('disable items', ['SetItemsOff'], {
    aliases: ['enable items'],
    flags: { 'disable items': '--off true', 'enable items': '--off false' },
  }),
  row('add lists', ['BringInList']),
  row('docs', ['ListDocuments', 'RankDocuments', 'GetDocument']),
  row('link docs', ['LinkDocuments']),
  row('unlink docs', ['UnlinkDocuments']),
  row('set current', ['SetCurrentDraft']),
  row('read files', ['ReadDocumentFile']),
  row('read sheets', ['ReadSheet']),
  row('read pages', ['ReadCitedPage'], planned),
  row('families', ['ListFamilies']),
  row('scan docs', ['LookForNewDocuments']),
  row('index', ['IndexDeal']),
  row('import questions', ['PreviewQaImport', 'ApplyQaImport']),
  row('import items', [
    'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  ], planned),
  row('import issues', ['PreviewIssuesList', 'ApplyIssuesList', 'ImportIssuesList'], planned),
  row('undo imports', ['PreviewUndoLastImport', 'UndoLastImport']),
  row('remove issues', ['RemoveIssuesList']),
  row('resolve conflicts', ['ResolveConflict']),
  row('restore versions', ['RestoreVersion']),
  row('undo', ['Undo']),
  row('retry', ['Retry']),
  row('discard', ['DiscardOperation']),
  row('search', ['SearchDeal']),
  row('gaps', ['OpenGaps']),
  row('brief', ['DealBrief']),
  row('ask', ['Ask', 'Chat'], planned),
  row('chats', ['Chats'], planned),
  row('history', ['History'], planned),
  // IndexingProgress is one part of what `status` reports.
  row('status', ['Status', 'IndexingProgress'], planned),
  row('conflicts', ['Conflicts'], planned),
  row('deleted', ['Deleted'], planned),
  row('export questions', ['ExportQuestions'], planned),
  row('export findings', ['ExportFindings'], planned),
  row('memo', ['MakeDealMemo'], planned),
  row('log', ['QaLogStatus', 'SetQaLogFolder'], planned),
  row('place edits', ['PlaceKeptEdit'], planned),
  row('login', ['SignIn'], planned),
  row('team', ['TeamFolder'], planned),
  row('model', ['Model'], planned),
];
