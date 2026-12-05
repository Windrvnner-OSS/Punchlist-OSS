/** #1739: The shared typed-name table: each typed name, its aliases, and the catalog entries it reaches. */
export const TYPED_NAMES = [
  {
    name: 'import items',
    aliases: ['import item'],
    entries: ['ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport'],
  },
  { name: 'import questions', aliases: [], entries: ['PreviewQaImport', 'ApplyQaImport'] },
  { name: 'import issues', aliases: [], entries: ['PreviewIssuesList', 'ApplyIssuesList'] },
  { name: 'remove issues', aliases: [], entries: ['RemoveIssuesList'] },
  {
    name: 'undo imports',
    aliases: ['undo import'],
    entries: ['PreviewUndoLastImport', 'UndoLastImport', 'UndoChecklistImport'],
  },
  { name: 'mark questions', aliases: [], entries: ['MarkQuestionsSeen'] },
  {
    name: 'log',
    aliases: [],
    entries: ['QaLogStatus', 'RetryQaLog', 'SetQaLogFolder', 'KeepImportedLog'],
  },
  { name: 'place edits', aliases: [], entries: ['PlaceKeptEdit'] },
] as const;
