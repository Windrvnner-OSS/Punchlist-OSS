import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { journalObservation } from '../../src/backend/journalAttachment';
import { journalOrder } from '../../src/backend/journalOrder';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, sealSave } from '../../src/backend/sealedSave';
import type { DocLine } from '../../src/backend/documents';

type Listing = Pick<ReturnType<typeof nodeFolder>, 'list' | 'readPublishedBytes'>;

export function journalFiles(folder: Listing, scope?: string) {
  return folder.list().flatMap((name) => {
    if (parsePublishedName(name)?.kind !== 'journal') return [];
    const bytes = folder.readPublishedBytes(name);
    if (!bytes) return [];
    const save = readSealedSave(bytes);
    return scope === undefined || scope === save.scope ? [{ name, save }] : [];
  });
}

export function journalText(root: string, pc?: string, scope = 'd1') {
  return journalFiles(nodeFolder(path.join(root, 'shared')), scope)
    .sort((first, second) => first.save.events[0].order - second.save.events[0].order)
    .map(({ save }) => JSON.stringify(journalObservation(save).line))
    .filter((text) => pc === undefined || JSON.parse(text).pc === pc)
    .map((text) => text + '\n').join('');
}

export function plantJournal(folder: Listing & { publishExclusiveBytes(name: string, bytes: Uint8Array): void },
  scope: string, rows: object[],
) {
  for (const row of rows) {
    const order = journalOrder(row as DocLine);
    const save = sealSave('journal', scope, randomUUID(), [Number.isSafeInteger(order) ? order : 0],
      Buffer.from(JSON.stringify(row)));
    folder.publishExclusiveBytes(publishedName(save), save.bytes);
  }
}

export function seedJournal(root: string, rows: object[], scope = 'd1') {
  const dir = path.join(root, 'shared');
  fs.mkdirSync(dir, { recursive: true });
  plantJournal({
    ...nodeFolder(dir),
    publishExclusiveBytes: (name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, { flag: 'wx' }),
  }, scope, rows);
}

/** Copy the indexed fixture without rewriting any sealed file or private proof as text. */
export function copyIndexedJournal(from: string, root: string) {
  fs.cpSync(path.join(from, 'vdr'), path.join(root, 'vdr'), { recursive: true });
  const rewrite = (text: string) => text.replaceAll(from, root)
    .replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(root).slice(1, -1));
  const local = path.join(root, 'local-office');
  fs.mkdirSync(local, { recursive: true });
  for (const name of ['hashes.json', 'hashes-new.jsonl', 'indexing.json', 'listings.json']) {
    const file = path.join(from, 'local-office', name);
    if (fs.existsSync(file)) fs.writeFileSync(path.join(local, name), rewrite(fs.readFileSync(file, 'utf8')));
  }
  const source = nodeFolder(path.join(from, 'shared'));
  const rows = journalFiles(source, 'd1').map(({ save }) => {
    const { line } = journalObservation(save);
    return JSON.parse(rewrite(JSON.stringify({ ...line, order: save.events[0].order }))) as DocLine;
  });
  seedJournal(root, rows);
}
