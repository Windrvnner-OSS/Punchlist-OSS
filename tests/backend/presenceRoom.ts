import path from 'node:path';
import { sha256 } from '../../src/domain/sha256';
import { idOf, keepLines, pc, pdf, put, tmp } from './docsKit';

export function roomAtScale(names: string[] = [], count = 2_000) {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const records = Array.from({ length: count }, (_, number) => {
    const name = names[number] ?? `File ${number}.pdf`;
    const bytes = pdf(`Contract ${number}`);
    put(room, name, bytes);
    return {
      v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: idOf(bytes), hash: sha256(bytes),
      name: path.basename(name), folder: room, rel: name, size: bytes.length, pages: 1,
      words: ['contract', ...Array.from({ length: 8 }, (_, word) => `file${number}x${word}`)],
    };
  });
  keepLines(root, records);
  const office = pc(root, 'office');
  return { root, room, office, records };
}
