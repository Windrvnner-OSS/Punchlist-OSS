/** #1739: Checklist rows for the shared typed-name table. The undo row also names the Q&A commands. */
export const CHECKLIST_IMPORT_TYPED_NAMES = [
  {
    name: 'import items',
    aliases: ['import item'],
    entries: ['ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport'],
  },
  {
    name: 'undo imports',
    aliases: ['undo import'],
    entries: ['PreviewUndoLastImport', 'UndoLastImport', 'UndoChecklistImport'],
  },
] as const;
