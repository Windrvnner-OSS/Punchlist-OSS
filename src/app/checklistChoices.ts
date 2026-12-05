/** The optional model checks for a checklist import (#1739). */
export interface ChecklistChoices {
  askSame: boolean;
  askReword: boolean;
}

export function initialChoices(
  { askSame = true, askReword }: Partial<ChecklistChoices>, reword: boolean,
): ChecklistChoices {
  return { askSame, askReword: askReword ?? reword };
}
