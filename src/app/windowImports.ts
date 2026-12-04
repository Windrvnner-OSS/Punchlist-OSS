import { z } from 'zod';
import { actionParseFailure } from './action';
import type { CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';
import { checklistImportRequests, windowChecklistImport } from './windowChecklistImport';
import { issuesImportRequests, windowIssuesImport } from './windowIssuesImport';

const requests = z.discriminatedUnion('name', [...checklistImportRequests, ...issuesImportRequests]);
const names = new Set<string>(requests.options.map(({ shape }) => shape.name.value));
export type WindowImportRequest = z.infer<typeof requests>;

// #1739: The catalog session owns both mounted forms and retires them with the window.
export function windowImports(store: Store) {
  const checklist = windowChecklistImport(store);
  const issues = windowIssuesImport(store);
  return {
    dispatch(request: CatalogRequest) {
      if (!names.has(request.name)) return;
      const parsed = requests.safeParse({ name: request.name, input: request.input });
      if (!parsed.success) return Promise.resolve(actionParseFailure(parsed.error));
      switch (parsed.data.name) {
        case 'OpenIssuesImport':
        case 'MountIssuesImport':
        case 'IssuesImport':
          return issues.dispatch(parsed.data);
        default:
          return checklist.dispatch(parsed.data);
      }
    },
    dispose() {
      checklist.dispose();
      issues.dispose();
    },
  };
}
