/**
 * The words a person types after a command, as the catalog entry's input properties they fill, in order (#1739).
 * `answer questions 12 "text"` fills `questionId` and `response`. An array property takes the words between the
 * scalars around it. Each step that opens commands adds its entries here; the test checks them against the schemas.
 */
export const POSITIONALS: Readonly<Record<string, readonly string[]>> = {
  GetDeal: ['deal'],
  Chats: ['chat'],
  DeleteDeal: ['dealId'],
  GetQuestion: ['question'],
  GetFinding: ['finding'],
  GetChecklistItem: ['item'],
  GetDocument: ['document'],
  SetResponse: ['questionId', 'response'],
  SetQuestionStatus: ['questionId'],
  DeleteQuestion: ['questionId'],
  RestoreQuestion: ['questionId'],
  SetFindingStatus: ['findingId'],
  DeleteFinding: ['findingId'],
  RestoreFinding: ['findingId'],
  Reassess: ['findingId'],
  CloseSettledQuestions: ['questionIds'],
  SearchDeal: ['query'],
  SearchAllDeals: ['query'],
  RankDocuments: ['query'],
  UndoChecklistImport: ['handle'],
  MarkQuestionsSeen: ['questions'],
  Undo: ['opId'],
  Retry: ['opId'],
  DiscardOperation: ['opId'],
  DismissNotice: ['noticeId'],
  RunNotice: ['intentId'],
  KeepText: ['target', 'text'],
  ReadKeptText: ['target'],
  DiscardKeptText: ['target'],
};
