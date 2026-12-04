// One limit on a folder's label everywhere: the commands that take a label, and the label taken from a folder's name.
import { describe, it, expect } from 'vitest';
import { CreateDeal, AddFolders, EditDeal, FOLDER_LABEL_MAX } from '../../src/app/commands/deals';
import '../ui/keptTextSession';
import { folderDealLabels } from '../../src/app/dealLabel';
import type { Deal } from '../../src/domain/model';
import { guessLabel, folderName } from '../../src/app/dealFolders';

const folder = (label: string) => ({ path: 'C:\\Deals\\vdr', label, files: 1, size: '0.1 GB' });
const dealId = 'd_01HPRBFXXXXXXXXXXXXXXXXXXX';

describe('a folder label', () => {
  it('is held to the same limit on a new deal, on folders added later and when it is changed', () => {
    const at = 'x'.repeat(FOLDER_LABEL_MAX); const over = at + 'x';
    expect(CreateDeal.input.safeParse({ name: 'Liberty', folders: [folder(at)] }).success).toBe(true);
    expect(CreateDeal.input.safeParse({ name: 'Liberty', folders: [folder(over)] }).success).toBe(false);
    expect(AddFolders.input.safeParse({ dealId, folders: [folder(over)] }).success).toBe(false);
    expect(EditDeal.input.safeParse({ dealId, folder: { path: 'C:\\Deals\\vdr', label: at } }).success).toBe(true);
    expect(EditDeal.input.safeParse({ dealId, folder: { path: 'C:\\Deals\\vdr', label: over } }).success).toBe(false);
  });

  it('taken from a long folder name is never cut: the folder starts with no label and shows its whole name', () => {
    const long = 'Project Proseware Virtual Data Room export for lenders and their advisors 2026';
    expect(guessLabel(`C:\\Deals\\${long}\\`)).toBe('');
    expect(folderName(`C:\\Deals\\${long}\\`)).toBe(long);
  });

  it('a name that fits is the label as it is', () => {
    expect(guessLabel('C:\\Deals\\Proseware VDR')).toBe('Proseware VDR');
    expect(guessLabel(`C:\\Deals\\${'y'.repeat(FOLDER_LABEL_MAX)}`)).toBe('y'.repeat(FOLDER_LABEL_MAX));
  });
});


it('keeps Locate labels unique across capitals and accents, including a reserved numbered label', () => {
  const createdAt = '2026-11-15T12:00:00.000Z';
  const entries = [
    ['accented', 'Project Lucérne', 'Wíngtip'],
    ['upper', 'Project LUCERNE', 'WINGTIP'],
    ['reserved', 'Project lucerne (Wingtip · Nov 15, 2026) (2)', ''],
  ];
  const deals = Object.fromEntries(entries.map(([id, name, counterparty]) =>
    [id, { id, name, counterparty, createdAt } as Deal]));
  const folders = entries.map(([dealId]) => ({ dealId, folder: 'Documents' }));
  const labels = [...folderDealLabels({ deals }, folders).values()];
  expect(labels).toEqual([
    'Project Lucérne (Wíngtip · Nov 15, 2026)',
    'Project LUCERNE (WINGTIP · Nov 15, 2026) (3)',
    'lucerne (Wingtip · Nov 15, 2026) (2)',
  ]);
});

it('numbers hundreds of equivalent Locate labels consecutively', () => {
  const createdAt = '2026-11-15T12:00:00.000Z';
  const entries = Array.from({ length: 400 }, (_, index) => {
    const name = index % 2 ? 'Project Lucérne' : 'PROJECT LUCERNE';
    const counterparty = index % 2 ? 'Wíngtip' : 'WINGTIP';
    return { id: `deal-${index}`, name, counterparty, createdAt } as Deal;
  });
  const deals = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
  const folders = entries.map(({ id }) => ({ dealId: id, folder: 'Documents' }));
  const labels = folderDealLabels({ deals }, folders);
  for (const [index, { id, name, counterparty }] of entries.entries()) {
    const suffix = index ? ` (${index + 1})` : '';
    expect(labels.get(id)).toBe(`${name} (${counterparty} · Nov 15, 2026)${suffix}`);
  }
});
