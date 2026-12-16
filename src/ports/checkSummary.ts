import type { MemoryChange } from './index';

/** An unread data-room folder identified by its saved deal root and relative location. */
export interface UnreadFolder {
  id: string;
  path: string;
  /** Short path for progress notices, never used as an identity. */
  noticePath: string;
}

/** `sample` counts how many cheap-model passes the standard model reviewed and how many it overturned. */
/**
 * `unchecked` is what the check could not check: checklist items left unsettled, and findings no model gave a usable
 * answer on. Only when both are zero was everything checked, and only then is `at` given; otherwise it is null and
 * the date of the last complete check stands. A backend that omits `unchecked` checked everything.
 */
/**
 * What a check came to. `checklistItems` is every item on the checklist. `itemsInRound` and `findingsInRound` are what
 * this round went over: an item that already has a finding is checked through that finding, so it is not in
 * `itemsInRound`, and findings with no item are in `findingsInRound`; a first pass or a check of what was left out goes
 * over only some of the items. `unchecked` is the part of the round that got no usable answer.
 */
export interface CheckSummary {
  at: string | null;
  checklistItems: number;
  itemsInRound: number;
  findingsInRound: number;
  toReassess: number;
  newFindings: number;
  sample: { size: number; overturned: number } | null;
  offerDeep: boolean;
  unchecked?: { items: number; findings: number };
  /**
   * folders in the data room this PC could not open and no PC has read:
   * while there are any the check is not complete
   */
  unread?: UnreadFolder[];
  memory?: MemoryChange[];
  memoryNotes?: string[];
}
