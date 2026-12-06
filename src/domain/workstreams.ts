import { WORKSTREAMS, type Finding } from './model';
import { namesMatch } from './names';

type Headings = { section?: string; subsection?: string };
type FindingWorkstream = Pick<Finding, 'workstream' | 'aiWorkstream'>;

/** A proposed name is taken only from the firm's list, in its configured spelling (#262). */
export function workstreamOf(value: unknown, workstreams: readonly string[] = WORKSTREAMS): string {
  if (typeof value !== 'string') return '';
  return workstreams.find((workstream) => namesMatch(workstream, value)) ?? '';
}

export const modelLeftWorkstreamBlank = (finding: FindingWorkstream): boolean =>
  finding.aiWorkstream === true && finding.workstream === '';

/** #1960: A checklist heading fills only a gap or a blank still owned by the model. */
export function checklistWorkstream(item?: Headings, finding?: FindingWorkstream): string {
  if (finding && !modelLeftWorkstreamBlank(finding)) return finding.workstream;
  return workstreamOf(item?.subsection) || workstreamOf(item?.section);
}
