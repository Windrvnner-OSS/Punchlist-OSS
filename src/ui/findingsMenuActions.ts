import { windowCatalog } from '../app/windowCatalog';
import type { useStore } from './hooks';

export function openFindingsDialog(
  store: ReturnType<typeof useStore>, dealId: string, kind: 'importIssues' | 'exportFindings' | 'deleted',
  menu: HTMLSpanElement | null, close: () => void,
) {
  // Focus the ⋯ button first, so closing the dialog returns there.
  menu?.querySelector('button')?.focus();
  close();
  if (kind === 'importIssues') {
    void windowCatalog(store).dispatch({ name: 'OpenIssuesImport', input: { dealId } });
  } else {
    store.ui({ dialog: { kind, dealId } });
  }
}
