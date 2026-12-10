import { expect, test, vi } from 'vitest';
import { openFolderTool } from '../../src/backend/agentCheckTools';
import { openFolder } from '../../src/backend/agentTree';
import { AgentRun } from '../../src/backend/agentRun';
import { treeKit } from '../../src/backend/agentTreeKit';
import { kitWith, question } from './agentCheckToolsKit';

vi.mock('../../src/backend/agentTree', async (original) => ({
  ...await original<typeof import('../../src/backend/agentTree')>(),
  openFolder: vi.fn(),
}));

test('shows every subfolder from a 1.1-million-entry page in order', () => {
  const count = 1_100_000;
  const items = Array.from({ length: count }, (_, index) => ({
    name: `Folder ${index}`, path: `Folder ${index}`, docs: 1,
  }));
  vi.mocked(openFolder).mockReturnValue({
    path: '', folders: { items, total: count, pages: 1, page: 1 },
    files: { items: [], total: 0, pages: 0, page: 1 },
  });
  const { kit } = kitWith(() => null);
  const tree = treeKit({
    dealId: 'd1', records: [], shut: new Map(), clean: new Map(), where: (record) => record.rel, rank: () => [],
  });
  const progress = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  const run = new AgentRun(kit, question(), progress, {
    width: 1, searchPage: count, chars: 100_000_000, limit: 1,
  });
  const lines = openFolderTool(run, tree, '', 1).split('\n');
  expect(lines[1]).toBe('Subfolders:');
  expect(lines).toHaveLength(count + 2);
  expect(items.every(({ path }, index) => lines[index + 2] === `  ${path} — 1 document`)).toBe(true);
}, 30_000);
