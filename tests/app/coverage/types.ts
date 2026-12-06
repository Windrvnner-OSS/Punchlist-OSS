/** The public workflows and the typed command that performs each one (#1739). */
export type CoverageRow = {
  /** `<area>#<row>`: the area and a stable coverage row ID. */
  id: string;
  what: string;
  /** A typed name from src/app/typedNames.ts. */
  command: string;
  /** A behavior test linked as `file > name`. */
  test?: string;
};
