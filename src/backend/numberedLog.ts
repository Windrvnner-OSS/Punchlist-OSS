import { expected, isKind } from '../domain/errors';
import { causeOf } from './aiFailure';
import type { Folder } from './logRepository';
import { noted } from '../ports/errorNotes';

/** The folder operations a numbered log needs; rotation also needs `createExclusive` and `remove`. */
export type NumberedFolder = Pick<Folder, 'append' | 'read' | 'list' | 'size'>
  & Partial<Pick<Folder, 'remove'>> & { createExclusive?(name: string): void };

/** One file's text, with the label a damaged line in it is reported under (empty for the newest file). */
// `unreadable` is why the file could not be read; the other files are still returned.
export interface NumberedText { name: string; text: string; where: string; unreadable?: string }

/** Count physical lines before skipping empty framing. Whitespace in damaged records stays as written. */
export function* numberedLines(text: string): IterableIterator<{ raw: string; line: number }> {
  for (const [index, raw] of text.split('\n').entries()) {
    if (raw !== '') yield { raw, line: index + 1 };
  }
}

/** Where a line goes, and what to do once it has been added. */
interface Placement { target: string; afterAdding?: () => void }

/**
 * A log kept as numbered files `<prefix>.<n>.jsonl` in a PC's local folder; the highest number is the one lines are
 * added to (Decision: drop the oldest). Used by the usage log and the failure log. `cap` is read on every add.
 *
 * Where the next line goes: once the newest file would pass half the cap, or all the files would pass the cap, a
 * newer file is created exclusively, so of several processes that decide together exactly one succeeds and the
 * others add to its file. Only after the line is in the new file are the older files deleted: every file but the
 * previous one, which goes too when it and the new line together pass the cap. A deletion therefore never touches a
 * file anyone is still choosing to add to (the previous one, dropped only for a line that large, is the exception),
 * and a line that cannot be added deletes nothing. Nothing is rewritten. A folder that cannot create exclusively or
 * remove keeps one growing file.
 *
 * One host runs per install (a second one finds the first's pipe taken, `src/host/connect.ts`), and every add in it is
 * synchronous, so no two processes add to these logs at once; the rotation takes no lock.
 */
export function numberedLog(local: NumberedFolder, prefix: string, cap: () => number) {
  const generationFile = new RegExp(`^${prefix}\\.(\\d+)\\.jsonl$`);
  const nameOf = (generation: number) => `${prefix}.${generation}.jsonl`;
  function generationsOf(): number[] {
    const numbers = local.list().flatMap((name) => {
      const match = generationFile.exec(name);
      return match ? [Number(match[1])] : [];
    });
    return numbers.sort((first, second) => first - second);
  }
  /** A file's text, null when it is gone, or why it cannot be read: one file never hides the others. */
  function readOne(generation: number): string | null | { unreadable: string } {
    try {
      return local.read(nameOf(generation));
    } catch (error) {
      return { unreadable: causeOf(error) };
    }
  }
  const sizeOf = (generation: number) => Math.max(0, local.size(nameOf(generation)));
  function placementFor(run: string): Placement {
    const generations = generationsOf();
    const current = generations.at(-1) ?? 1;
    const limit = cap();
    const runSize = Buffer.byteLength(run);
    const size = sizeOf(current);
    const older = generations.slice(0, -1).reduce((sum, generation) => sum + sizeOf(generation), 0);
    const wanted = (size > 0 && size + runSize > limit / 2) || size + older + runSize > limit;
    if (!wanted || !local.createExclusive || !local.remove) return { target: nameOf(current) };
    try {
      local.createExclusive(nameOf(current + 1));
    } catch (error) {
      if (isKind(error, 'EEXIST')) {
        expected(error, 'EEXIST');
        return { target: nameOf(generationsOf().at(-1) ?? current) }; // another process rotated first
      }
      noted(error, 'rotating the log');
      return { target: nameOf(current) };
    }
    const through = size + runSize > limit ? current : current - 1;
    return { target: nameOf(current + 1), afterAdding: () => dropOlder(generations, through) };
  }

  /** Deletes every file numbered up to `through`; one that cannot be deleted is deleted by a later rotation. */
  function dropOlder(generations: number[], through: number): void {
    for (const generation of generations.filter((number) => number <= through)) {
      try {
        local.remove?.(nameOf(generation));
      } catch (error) { noted(error, 'removing an old log file'); /* a later rotation deletes it */ }
    }
  }

  return {
    /** Add `text` (whole lines) to the newest file, rotating first when it is due. */
    append(text: string): void {
      const { target, afterAdding } = placementFor(text);
      local.append(target, text);
      afterAdding?.();
    },
    /** Every file's text, oldest first; a file a rotation deleted after it was listed restarts the listing. */
    read(): NumberedText[] {
      for (let attempt = 0; ; attempt++) {
        const generations = generationsOf();
        const texts = generations.map((generation) => readOne(generation));
        if (texts.includes(null) && attempt < 3) continue;
        return generations.map((generation, index) => {
          const read = texts[index];
          const where = index < generations.length - 1 ? ` (${nameOf(generation)})` : '';
          const name = nameOf(generation);
          if (read === null) return { name, text: '', where, unreadable: 'The file was gone when it was read' };
          if (typeof read === 'object') return { name, text: '', where, unreadable: read.unreadable };
          return { name, text: read, where };
        });
      }
    },
  };
}
