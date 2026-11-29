export const PUSHED_AGENT_TRAILER_COMMITS: Set<string>;
export function withoutPushedCommits<T extends { sha: string }>(records: T[], skipped?: Set<string>): T[];
