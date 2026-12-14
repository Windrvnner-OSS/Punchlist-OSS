export interface CallFilter {
  runId?: string;
  step?: string;
  item?: string;
}

export interface CallEntry {
  runId: string;
  step: string;
  item: string | string[] | null;
  agent: string | null;
  attempt: number;
  start: string;
  durationMs: number;
  queueWaitMs: number;
  'gen_ai.operation.name': 'text_completion' | 'chat';
  'gen_ai.provider.name': string;
  'gen_ai.request.model': string;
  'gen_ai.usage.input_tokens': number | null;
  'gen_ai.usage.output_tokens': number | null;
  'error.type': string | null;
  errors: string[];
  replies: string[];
}

export type CallLogEntry = CallEntry | { line: number; raw: string; error: string };
