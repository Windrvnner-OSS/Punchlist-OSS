import { whenSettled } from '../../src/domain/errors';
import { type ChildSpec, startChild } from '../processChild';

/** Cancellation still goes through the CLI's SIGINT handler and reports the original reason after settlement. */
export async function runProviderChild(spec: ChildSpec, input = '', signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason;
  const child = startChild(spec);
  const stop = () => {
    if (signal) void whenSettled(child.stop('sigint', 'the provider CLI command to interrupt', signal.reason));
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    child.end(input);
    const result = await child.result;
    return { ...result, code: result.code ?? 1 };
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
