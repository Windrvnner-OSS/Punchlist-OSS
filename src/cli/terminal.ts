import type { Writable } from 'node:stream';
import { isKind } from '../domain/errors';
import { errorChainText } from '../domain/result';

/** Where text goes. A `Writable` fits, so a test can pass a plain stream. */
export interface TextSink {
  write(text: string): unknown;
}

export type WriteFailure =
  /** The reader closed the pipe (EPIPE): not an error, the reader left on purpose. */
  | { stream: 'stdout' | 'stderr'; closed: true }
  /** Any other failed write, with the error's own text and causes. */
  | { stream: 'stdout' | 'stderr'; closed: false; message: string };

/** A sink that can say whether what was written reached its reader (a question nobody saw must not be answered). */
export interface DeliverySink extends TextSink {
  /** Whether the stream is a terminal. */
  isTTY: boolean;
  delivered(): Promise<boolean>;
}

export interface Terminal {
  /** The primary output: results and JSON. */
  out: DeliverySink;
  /** Messages, prompts and errors. */
  err: DeliverySink;
  /** Wait for every write to finish, then return the first write failure (a closed pipe or a real error). */
  settle(): Promise<WriteFailure | undefined>;
}

/**
 * Own one output stream: Node ignores SIGPIPE, so a closed pipe or a full disk arrives as a stream `error` event,
 * and an event with no listener throws out of the program. The first error is kept and later writes are dropped
 * (nothing can be delivered).
 */
function guarded(stream: Writable & { isTTY?: boolean }, name: WriteFailure['stream']) {
  let pending = 0;
  let broken = false;
  let failure: WriteFailure | undefined;
  const waiting: (() => void)[] = [];
  const keep = (error: unknown) => {
    if (broken) return;
    broken = true;
    failure = isKind(error, 'EPIPE')
      ? { stream: name, closed: true }
      : { stream: name, closed: false, message: errorChainText(error) };
  };
  stream.on('error', keep);
  const sink: DeliverySink = {
    isTTY: Boolean(stream.isTTY),
    async delivered() {
      return (await settled()) === undefined;
    },
    write(text) {
      if (broken) return;
      pending += 1;
      stream.write(text, (error) => {
        if (error != null) keep(error);
        pending -= 1;
        if (pending === 0) for (const wake of waiting.splice(0)) wake();
      });
    },
  };
  // the error event follows the write callback, so wait one more turn before reading the outcome
  const settled = async () => {
    if (pending > 0) await new Promise<void>((resolve) => void waiting.push(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    return failure;
  };
  return { sink, settled };
}

/**
 * Where a question can be shown: stderr, else stdout when only that is a terminal (as Python's getpass falls back).
 * With JSON output stdout carries only the envelope, so a question never goes there.
 */
export function promptSinkOf<T extends { isTTY?: boolean }>(
  io: { stdout: T; stderr: T }, format: 'text' | 'json',
): T | undefined {
  if (io.stderr.isTTY) return io.stderr;
  return io.stdout.isTTY && format === 'text' ? io.stdout : undefined;
}

export function ownTerminal(streams: { stdout: Writable; stderr: Writable }): Terminal {
  const out = guarded(streams.stdout, 'stdout');
  const err = guarded(streams.stderr, 'stderr');
  return {
    out: out.sink,
    err: err.sink,
    async settle() {
      const [first, second] = await Promise.all([out.settled(), err.settled()]);
      return first ?? second;
    },
  };
}
