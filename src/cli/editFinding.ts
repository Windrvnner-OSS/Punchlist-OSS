import { FindingEditSnapshot } from '../app/commands/findings';
import type { CatalogRequest } from '../app/dispatchCatalog';
import { fail, invalid, ok, rejected } from '../domain/result';
import type { CatalogClient } from './main';
import type { DealLabel } from './output';
import type { Reporter } from './report';

const EDITABLE_FIELDS = ['title', 'workstream', 'body'];

/** The CLI fills missing words from the snapshot before sending the complete command to the host (#1935). */
export function findingEditCliSchema(name: string, schema: object): object {
  if (name !== 'EditFinding') return schema;
  const { required = [] } = schema as { required?: string[] };
  return { ...schema, required: required.filter((property) => !EDITABLE_FIELDS.includes(property)) };
}

/** Complete this CLI-only partial edit before dispatching the host's unchanged command (#1935). */
export async function prepareFindingEdit(
  client: CatalogClient, request: CatalogRequest, report: Reporter, command: string, shown: DealLabel | null,
): Promise<CatalogRequest | number> {
  if (request.name !== 'EditFinding') return request;
  const completed = await fillFindingEdit(client, request.input as Record<string, unknown>);
  if (!completed.ok) return report.inputFailure(command, shown, completed.error);
  return { ...request, input: completed.value };
}

async function fillFindingEdit(client: CatalogClient, input: Record<string, unknown>) {
  if (!EDITABLE_FIELDS.some((field) => Object.hasOwn(input, field))) {
    return fail(invalid('Supply at least one of --title, --workstream or --body.'));
  }
  let source = input.base;
  if (source === undefined) {
    const read = await client.dispatch({
      name: 'GetFinding', input: { deal: input.dealId, finding: input.findingId },
    });
    if (!read.ok) return read;
    source = read.value.kind === 'action' ? read.value.data : undefined;
  }
  const base = FindingEditSnapshot.safeParse(source);
  if (!base.success) {
    return input.base === undefined
      ? fail(rejected('The finding read did not return its title, workstream and body.'))
      : fail(invalid('--base needs a JSON finding snapshot with title, workstream and body.'));
  }
  return ok({ ...base.data, ...input, base: base.data });
}
