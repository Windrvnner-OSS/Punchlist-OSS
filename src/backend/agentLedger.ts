import { asData } from './documentData';
import type { Checkpoint } from './agentCheckpoint';

export type Entry = {
  readonly call: string;
  readonly text: string;
  readonly chars: number;
  readonly pinned: boolean;
  readonly isError?: boolean;
  readonly rerun: () => void;
  /** the call's position in the turn's reply, when the turn had several calls */
  readonly callAt?: number;
  /** the call's tool threw: its text is the failure, which a service with a field for it is told */
  readonly failed?: boolean;
};

/** Tool results are appended in the order the run received them. */
export class RunLedger {
  private readonly results: Entry[] = [];

  checkpoint?: Checkpoint;

  get entries(): readonly Entry[] {
    return this.results;
  }

  add(
    call: string, text: string, rerun = () => {}, pinned = false, callAt?: number, failed = false, isError = false,
  ): Entry {
    const entry = { call, text, chars: text.length, rerun, pinned, callAt,
      ...(failed ? { failed } : {}), ...(isError ? { isError } : {}) };
    this.results.push(entry);
    return entry;
  }

  numbered(): string {
    const checkpoint = this.checkpoint;
    const tail = this.results.flatMap(({ text, pinned }, index) =>
      pinned || index >= (checkpoint?.covers ?? 0) ? [`${index + 1}. ${text}`] : []);
    return [
      ...(checkpoint ? [
        `Earlier research index:\n${asData(checkpoint.index)}\n\nSummary:\n${asData(checkpoint.prose)}`,
      ] : []),
      ...tail,
    ].join('\n\n');
  }
}

/** Describe only the dispatched tool's arguments, without copying notes, answers or pasted contents. */
export function toolCall(tool: string, args: Record<string, unknown>): string {
  const fields = ARGUMENTS.get(tool) ?? [];
  const parameters = Object.fromEntries(fields.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
  if (tool === 'add_questions') {
    const count = Array.isArray(args.questions) ? args.questions.length : 0;
    return `${tool} (${count} entries)`;
  }
  return `${tool} ${JSON.stringify(parameters)}`;
}

const ARGUMENTS = new Map<string, string[]>([
  ['search', ['what', 'query', 'page']],
  ['read', ['docs', 'sheet', 'rows', 'columns']],
  ['folder', ['folder', 'path', 'name', 'lookFor', 'lookfor', 'query', 'focus', 'all']],
  ['brief', ['page']],
  ['open_folder', ['folder']],
  ['find', ['query', 'page']],
  ['memory', ['command', 'path', 'old_path', 'new_path']],
]);
