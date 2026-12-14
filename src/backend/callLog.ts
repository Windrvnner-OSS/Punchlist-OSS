import { z } from 'zod';
import { control } from '../control';
import { expected } from '../domain/errors';
import type { CallEntry, CallFilter, CallLogEntry } from '../ports/calls';
import { noted } from '../ports/errorNotes';
import {
  callContext, interactiveCall, recordCall, recordCallError, rememberCallReply, withTransportTrace, type CallContext,
} from './callTrace';
import { markModelJobRan } from './jobRunner';
import { modelGate, type ModelGate } from './modelGate';
import { numberedLines, numberedLog, type NumberedFolder } from './numberedLog';
import type { ModelService, ReportUse } from './service';
import { currentStopSignal } from './signInToken';

const tokenCount = z.number().nonnegative().nullable();
const entrySchema = z.object({
  runId: z.string(), step: z.string(), agent: z.string().nullable(),
  item: z.union([z.string(), z.array(z.string())]).nullable(),
  attempt: z.number().int().positive(), start: z.iso.datetime(), durationMs: z.number().nonnegative(),
  queueWaitMs: z.number().nonnegative(), 'gen_ai.operation.name': z.enum(['text_completion', 'chat']),
  'gen_ai.provider.name': z.string(), 'gen_ai.request.model': z.string(),
  'gen_ai.usage.input_tokens': tokenCount, 'gen_ai.usage.output_tokens': tokenCount,
  'error.type': z.string().nullable(), errors: z.array(z.string()), replies: z.array(z.string()),
});

function readCall(name: string, raw: string, line: number): CallLogEntry {
  try {
    const parsed = entrySchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch (error) {
    expected(error, SyntaxError);
  }
  return { line, raw, error: `Damaged call log line (${name})` };
}

function matchesItem(item: CallEntry['item'], wanted?: string): boolean {
  return wanted === undefined || (Array.isArray(item) ? item.includes(wanted) : item === wanted);
}

export function callLog(
  folder: NumberedFolder,
  cap = () => control.debug.callLogBytes,
  enabled = () => control.debug.callLog,
) {
  const files = numberedLog(folder, 'calls', cap, { flush: false });
  return {
    enabled,
    append(entry: CallEntry): void {
      try {
        files.append(`\n${JSON.stringify(entry)}\n`);
      } catch (error) {
        noted(error, 'saving the model call log');
      }
    },
    read(filter: CallFilter = {}): CallLogEntry[] {
      return files.read().flatMap(({ name, text, unreadable }) => unreadable === undefined
        ? Array.from(numberedLines(text), ({ raw, line }) => readCall(name, raw, line))
        : [{ line: 0, raw: '', error: `Unreadable call log file ${name}: ${unreadable}` }])
        .filter((entry) => 'error' in entry || (
          (filter.runId === undefined || entry.runId === filter.runId)
          && (filter.step === undefined || entry.step === filter.step)
          && matchesItem(entry.item, filter.item)
        ));
    },
  };
}

type CallLog = ReturnType<typeof callLog>;
type Operation = CallEntry['gen_ai.operation.name'];

interface Invocation {
  operation: Operation;
  model: string;
  report?: ReportUse;
  meta: CallContext;
  provider: string;
  queuedAt: number;
}

function callEntry(call: Invocation, began: number): CallEntry {
  const { rejected, ...meta } = call.meta;
  return {
    ...meta,
    start: new Date().toISOString(), durationMs: 0, queueWaitMs: Math.max(0, began - call.queuedAt),
    'gen_ai.operation.name': call.operation, 'gen_ai.provider.name': call.provider,
    'gen_ai.request.model': call.model, 'gen_ai.usage.input_tokens': null, 'gen_ai.usage.output_tokens': null,
    'error.type': rejected === undefined ? null : 'rejected', errors: rejected === undefined ? [] : [rejected],
    replies: [],
  };
}

function reportFor(entry: CallEntry, report?: ReportUse): ReportUse {
  return (use) => {
    entry['gen_ai.usage.input_tokens'] = (entry['gen_ai.usage.input_tokens'] ?? 0) + use.input;
    entry['gen_ai.usage.output_tokens'] = (entry['gen_ai.usage.output_tokens'] ?? 0) + use.output;
    report?.(use);
  };
}

async function loggedCall<T>(log: CallLog, call: Invocation, go: (report?: ReportUse) => Promise<T>): Promise<T> {
  const began = performance.now();
  const entry = callEntry(call, began);
  try {
    const result = await withTransportTrace(entry, () => go(reportFor(entry, call.report)));
    rememberCallReply(entry, result);
    return result;
  } catch (error) {
    recordCallError(entry, error);
    throw error;
  } finally {
    entry.durationMs = performance.now() - began;
    recordCall(entry, log.append);
  }
}

/** Service methods other than model calls bypass admission, even when used during a turn. */
export function wrapService(
  service: ModelService, gate: ModelGate = modelGate, log?: CallLog, provider = 'stand-in',
): ModelService {
  const invoke = async <T>(
    operation: Operation, model: string, report: ReportUse | undefined, go: (report?: ReportUse) => Promise<T>,
  ): Promise<T> => {
    const queuedAt = performance.now();
    const priority = (interactiveCall() ?? (operation === 'chat')) ? 1 : 0;
    const admission = gate.acquire(currentStopSignal(), priority);
    // An available permit lets the connector check credentials before returning to its caller.
    const release = admission.immediate ?? await admission;
    try {
      markModelJobRan();
      return await (log?.enabled()
        ? loggedCall(log, { operation, model, report, meta: callContext(operation),
          provider, queuedAt }, go)
        : go(report));
    } finally {
      release();
    }
  };
  const complete: ModelService['complete'] = (input, report, chars) =>
    invoke('text_completion', input.model, report, (use) => service.complete(input, use, chars));
  return new Proxy(service, {
    get(target, key) {
      if (key === 'complete') return complete;
      if (key === 'converse') {
        const talk = target.converse;
        const converse: ModelService['converse'] = talk && ((input, report) =>
          invoke('chat', input.model, report, (use) => talk.call(target, input, use)));
        return converse;
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
