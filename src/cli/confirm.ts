import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { ConfirmationPreview } from '../app/actionConfirmation';
import type { ActionOutcome } from '../app/dispatchCatalog';
import type { Result } from '../domain/result';
import type { CatalogClient } from './main';

/** Answer a big action's stages at a terminal, on the connection that described it, so its receipt is still live. */
export async function confirmHere(
  client: CatalogClient, first: ConfirmationPreview, stdin: Readable, stdout: Writable,
): Promise<Result<ActionOutcome>> {
  const lines = createInterface({ input: stdin, terminal: false })[Symbol.asyncIterator]();
  const ask = async (question: string) => {
    stdout.write(question);
    return (await lines.next()).value as string | undefined;
  };
  let preview = first;
  for (;;) {
    for (const record of preview.affected) stdout.write(`  ${record.kind}: ${record.label}\n`);
    const answer = preview.stage === 'typeDealName'
      ? { kind: 'typeName' as const, name: (await ask('Type the deal\'s exact name to delete it: ')) ?? '' }
      : await ask('Approve? [y/N] ').then((reply) => (/^y(es)?$/i.test(reply ?? '')
        ? { kind: 'approve' as const } : { kind: 'cancel' as const }));
    const result = await client.confirm(preview.receipt, answer);
    if (!result.ok || result.value.kind !== 'confirmation') return result;
    preview = result.value;
  }
}
