// Commits already pushed to main whose message carries a co-author trailer for the coding agent, added by GitHub's
// squash merge (#1560). History is never rewritten, so the commit message check skips exactly these commits, by full
// id. A squash merge sets its own message, and the check refuses a branch commit under a coding tool identity, so
// nothing more is added to this list.
export const PUSHED_AGENT_TRAILER_COMMITS = new Set([
  '50f130476fec3a4929fc48b8bd799e3a8b815377',
  '7e48e9316072d1a75a8722b0b66e2a0b399d702d',
  '98acffc347a65d4b939dcc59784decde1eac637f',
]);

/** The `{ sha, message }` records without the pushed commits of `skipped`; their messages are not read. */
export function withoutPushedCommits(records, skipped = PUSHED_AGENT_TRAILER_COMMITS) {
  return records.filter(({ sha }) => !skipped.has(sha));
}
