/**
 * The coverage list: every action and display a screen offers, and the public command that does it (#1739).
 * One file per area, named by the owning step's work; a lane edits the rows its commands open.
 */
export type CoverageStep = 'public' | 'display' | 2 | 3 | 4 | 5 | 6 | 7;

export type CoverageRow = {
  /** `<area>#<row>`: the area file's name and a stable row id. */
  id: string;
  /** What the screen offers or shows, in plain words. */
  what: string;
  /** A typed name from the table (src/app/typedNames.ts) that does it. */
  command?: string;
  /** `public` once the command is public, `display` for window-only state, else the step that opens the command. */
  step: CoverageStep;
  /** A hosted catalog entry and the behavior test that dispatches it. */
  evidence?: { file: string; name: string; entry: string };
  /** What a public command still lacks for this row (a filter, a field, a count), when a later step adds it. */
  gap?: string;
  /** Why a row has no command because a decision replaced what it did. */
  ruling?: string;
  /** Why a `display` row may stay in the window. */
  reason?: string;
};
