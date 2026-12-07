// The proof's scripted model with one addition (#2009): while the file named by PUNCHLIST_PROOF_HOLD_MEMO exists, the
// deal memo's summary ask never answers, as a service that has stopped responding would not. The ask is noted in that
// file, so a test knows the memo reached the model.
import { appendFileSync, existsSync } from 'node:fs';
import { standInScript as scripted } from './standIn';

type Call = Parameters<typeof scripted>[0];

export function standInScript(call: Call): string | Promise<string> {
  const hold = process.env.PUNCHLIST_PROOF_HOLD_MEMO;
  if (hold && existsSync(hold) && call.prompt.includes('Write the summary of a deal memo')) {
    appendFileSync(hold, 'asked\n');
    return new Promise<string>(() => undefined);
  }
  return scripted(call);
}
