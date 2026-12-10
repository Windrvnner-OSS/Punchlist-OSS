import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { errorChainText, fail, ok, type Result } from '../domain/result';
import type { HostConnection } from './connect';
import type { FileGrant } from './fileGrants';

/** #1739: Only the caller's process resolves and reads the typed path. */
export async function stageFileAtPath(
  client: { catalog: Pick<HostConnection['catalog'], 'stageFile'> }, path: string,
): Promise<Result<{ fileGrant: FileGrant; name: string }>> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error) {
    return fail({ kind: 'failed', message: errorChainText(error) });
  }
  const name = basename(path);
  const staged = await client.catalog.stageFile({ name, bytes });
  return staged.ok ? ok({ ...staged.value, name }) : staged;
}
