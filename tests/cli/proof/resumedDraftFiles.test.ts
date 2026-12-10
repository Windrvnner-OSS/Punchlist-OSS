import { expect, test } from 'vitest';
import { resumedDraftFiles } from './resumedDraftFiles';

test('the resume fixture keeps question journals on disk and buffers only local recovery snapshots', () => {
  const disk = new Map([['ops-PC.json', 'stopped receipts']]);
  const folder = {
    read: (name: string) => disk.get(name) ?? null,
    write: (name: string, text: string) => { disk.set(name, text); },
  };
  let resumed = false;
  const files = resumedDraftFiles(folder, () => resumed);
  expect(files.read('ops-PC.json')).toBe('stopped receipts');
  resumed = true;
  expect(files.read('ops-PC.json')).toBe('stopped receipts');
  files.write('ops-PC.json', 'resumed receipts');
  files.write('pending-changes-PC.json', 'ownership');
  files.write('changes-PC-deal-1.jsonl', 'question change');
  expect(files.read('ops-PC.json')).toBe('resumed receipts');
  expect(files.read('pending-changes-PC.json')).toBe('ownership');
  expect(disk.get('ops-PC.json')).toBe('stopped receipts');
  expect(disk.has('pending-changes-PC.json')).toBe(false);
  expect(disk.get('changes-PC-deal-1.jsonl')).toBe('question change');
  resumed = false;
  expect(files.read('ops-PC.json')).toBe('resumed receipts');
  expect(disk.get('ops-PC.json')).toBe('resumed receipts');
  expect(disk.get('pending-changes-PC.json')).toBe('ownership');
});
