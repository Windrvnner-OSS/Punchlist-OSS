/** A section of the deal's details as the lookup is shown it: the handle names it in the reply (#1739). */
export type ShownSection = { handle: string; heading: string; text: string };

/** What the lookup proposes for the details topic. Code applies it and refuses a section that has changed (#1739). */
export type SectionOperation =
  | { action: 'add'; heading: string; text: string }
  | { action: 'replace'; handle: string; heading: string; shown?: string; text: string }
  | { action: 'rename'; handle: string; heading: string; shown?: string; newHeading: string }
  | { action: 'remove'; handle: string; heading: string; shown?: string };
