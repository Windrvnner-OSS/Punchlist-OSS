import { WORKSTREAMS, type Finding } from './model';
import { namesMatch } from './names';

/** Match the firm's spelling under the app's name rule (#262). */
export function workstreamOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  return WORKSTREAMS.find((workstream) => namesMatch(workstream, value)) ?? '';
}

type WorkstreamSource = Pick<Finding, 'workstream' | 'aiWorkstream'>;
export type ItemHeadings = { dealId: string; section?: string; subsection?: string };

/** #1960: Only an item on this deal fills a blank the model left, never a person's blank. */
export function workstreamFor(dealId: string, item?: ItemHeadings, finding?: WorkstreamSource): string {
  if (finding && (finding.workstream || finding.aiWorkstream !== true)) return finding.workstream;
  if (item?.dealId !== dealId) return '';
  return workstreamOf(item.subsection) || workstreamOf(item.section);
}
