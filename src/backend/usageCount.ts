import type { UsageLine } from './ai';
import type { ModelService } from './service';

/** One call counted in a usage tally: the model's calls, files, the text sent (shared prefix included) and received. */
export function addToTally(
  tally: Map<string, UsageLine>,
  kind: string,
  input: Parameters<ModelService['complete']>[0],
  reply: string,
  sentChars = input.prompt.length + (input.shared?.length ?? 0),
): void {
  const key = `${kind}|${input.model}`;
  const line = tally.get(key) ?? { kind, model: input.model, calls: 0, docs: 0, sent: 0, received: 0 };
  line.calls++;
  line.docs += input.files?.length ?? 0;
  line.sent += sentChars;
  line.received += reply.length;
  tally.set(key, line);
}
