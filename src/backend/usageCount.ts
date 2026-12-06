import type { UsageLine } from '../ports/usage';
import type { ModelService, TokenUse } from './service';

/** A call's counts added to another's: a call the service answered in more than one piece reports each piece. */
export function addUse(sum: TokenUse | undefined, use: TokenUse): TokenUse {
  if (!sum) return { ...use };
  return {
    input: sum.input + use.input,
    output: sum.output + use.output,
    cacheRead: (sum.cacheRead ?? 0) + (use.cacheRead ?? 0),
    cacheWrite: (sum.cacheWrite ?? 0) + (use.cacheWrite ?? 0),
    unreported: (sum.unreported ?? 0) + (use.unreported ?? 0),
  };
}

/**
 * One call counted in a usage tally: the model's calls, files, the text sent (shared prefix included) and received,
 * and the tokens the service reported for it. A service that reported none makes the call `unreported`: nothing is
 * estimated in its place.
 */
export function addToTally(
  tally: Map<string, UsageLine>,
  kind: string,
  input: Parameters<ModelService['complete']>[0],
  reply: string,
  use?: TokenUse,
  sentChars = input.prompt.length + (input.shared?.length ?? 0),
): void {
  const key = `${kind}|${input.model}`;
  const line = tally.get(key) ?? {
    kind, model: input.model, calls: 0, docs: 0, sent: 0, received: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unreported: 0,
  };
  line.calls++;
  line.docs += input.files?.length ?? 0;
  line.sent += sentChars;
  line.received += reply.length;
  if (use) {
    line.inputTokens += use.input;
    line.outputTokens += use.output;
    line.cacheReadTokens += use.cacheRead ?? 0;
    line.cacheWriteTokens += use.cacheWrite ?? 0;
    line.unreported += use.unreported ?? 0;
  } else {
    line.unreported++;
  }
  tally.set(key, line);
}
