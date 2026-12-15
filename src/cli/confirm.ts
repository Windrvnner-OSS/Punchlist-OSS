import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { ConfirmationAnswer, ConfirmationPreview } from '../app/actionConfirmation';
import type { ActionOutcome } from '../app/dispatchCatalog';
import { ok, type Result } from '../domain/result';
import { escapeLine } from './escapeLine';
import type { CatalogClient } from './main';
import { textJson } from './output';
import { twinImpactLines } from './twinImpact';
import type { TextSink } from './terminal';

/** Where questions go; a sink that can report delivery lets an unseen question be canceled, not answered. */
type PromptSink = TextSink & { delivered?: () => Promise<boolean> };

/** Answer a big action's stages at a terminal, on the connection that described it, so its receipt is still live. */
export async function confirmHere(
  client: CatalogClient, first: ConfirmationPreview, stdin: Readable, prompt: PromptSink,
): Promise<Result<ActionOutcome>> {
  const reader = createInterface({ input: stdin, terminal: false });
  // readline ends on `end`, not on `close`: a terminal that is destroyed without ending would leave a question waiting
  stdin.once('close', () => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  // a stream that ended on its own is destroyed once read; one destroyed before it ended was hung up on
  let ended = stdin.readableEnded;
  stdin.once('end', () => { ended = true; });
  if (stdin.destroyed || stdin.readableEnded) reader.close();
  const ask = async (question: string) => {
    prompt.write(question);
    // the list and the question must have reached the person before an answer counts
    if ((await prompt.delivered?.()) === false) return undefined;
    const line = (await lines.next()).value as string | undefined;
    // an answer typed just before the terminal went away is not an answer from a person who is still there
    return stdin.destroyed && !ended ? undefined : line;
  };
  const answerTo = async (preview: ConfirmationPreview): Promise<ConfirmationAnswer | undefined> => {
    for (const record of preview.affected) {
      const label = escapeLine(`${record.kind}: ${record.label}`);
      prompt.write(`  ${label}\n`);
    }
    const twinLines = twinImpactLines(preview.impact);
    if (twinLines) prompt.write(twinLines.map((line) => `${line}\n`).join(''));
    else if (preview.impact !== undefined) prompt.write(`  Impact: ${textJson(preview.impact)}\n`);
    if (preview.stage === 'typeDealName') {
      const name = await ask('Type the deal\'s exact name to delete it: ');
      return name === undefined ? undefined : { kind: 'typeName', name };
    }
    return /^y(es)?$/i.test((await ask('Approve? [y/N] ')) ?? '') ? { kind: 'approve' } : undefined;
  };
  try {
    let preview = first;
    for (;;) {
      const answer = await answerTo(preview);
      // anything but a typed name or a yes cancels, including a terminal that closed
      const result = await client.confirm(preview.receipt, answer ?? { kind: 'cancel' });
      // a cancel the host could not record is its error, not a quiet success
      if (!answer) return result.ok ? ok({ kind: 'canceled' }) : result;
      if (!result.ok || result.value.kind !== 'confirmation') return result;
      preview = result.value;
    }
  } finally {
    // an open terminal keeps the program running after the last answer
    reader.close();
  }
}
