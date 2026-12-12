import type { Folder } from '../../src/domain/model';
import type { ChecklistRow, DealProgress } from '../../src/ports';

/** Simulates read counts once the mock first pass has produced checklist results. */
export function mockProgress(_dealId: string, folders: Folder[], rows: ChecklistRow[]): DealProgress {
  const passed = rows.length > 0;
  const count = (result: ChecklistRow['result']) => rows.filter((row) => row.result === result).length;
  return {
    folders: folders.map((folder) => {
      const files = folder.files;
      // The mock simulates roughly 6% read after the first pass, using two separately rounded shares.
      const read = passed ? Math.min(files, Math.max(1, Math.round(files * 0.04)) + Math.round(files * 0.02)) : 0;
      return { folder: folder.path, files, read };
    }),
    checklist: {
      items: rows.length,
      satisfied: count('satisfied'),
      findings: count('finding'),
      gaps: count('gap'),
      unsettled: count('unsettled') + count('unchecked'),
    },
  };
}
