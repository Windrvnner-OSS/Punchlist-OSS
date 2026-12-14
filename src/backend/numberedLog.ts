import { expected, isKind } from '../domain/errors';
import { causeOf } from './aiFailure';
import type { AppendOptions, Folder } from './folder';
import { noted } from '../ports/errorNotes';

/** The folder operations a numbered log needs; rotation also needs `createExclusive` and `remove`. */
export type NumberedFolder = Pick<Folder, 'append' | 'read' | 'list' | 'size'>
  & Partial<Pick<Folder, 'remove'>> & { createExclusive?(name: string): void };

/** One file's text, with the label a damaged line in it is reported under (empty for the newest file). */
// `unreadable` is why the file could not be read; the other files are still returned.
interface NumberedText { name: string; text: string; where: string; unreadable?: string }

/** Count physical lines before skipping empty framing. Whitespace in damaged records stays as written. */
export function* numberedLines(text: string): IterableIterator<{ raw: string; line: number }> {
  for (const [index, raw] of text.split('\n').entries()) {
    if (raw !== '') yield { raw, line: index + 1 };
  }
}

interface GenerationSize { current: number; size: number; older: number }
interface Placement {
  target: number;
  next?: GenerationSize;
  afterAdding?: () => boolean;
}

function wantsRotation({ size, older }: GenerationSize, bytes: number, limit: number): boolean {
  return (size > 0 && size + bytes > limit / 2) || size + older + bytes > limit;
}

/** A later rotation retries any deletion that could not be made. */
function dropOlder(
  local: NumberedFolder, generations: number[], through: number, nameOf: (generation: number) => string,
): boolean {
  let allDropped = true;
  for (const generation of generations.filter((number) => number <= through)) {
    try {
      local.remove?.(nameOf(generation));
    } catch (error) {
      noted(error, 'removing an old log file');
      allDropped = false;
    }
  }
  return allDropped;
}

/**
 * A log kept as numbered files `<prefix>.<n>.jsonl` in a PC's local folder; the highest number is the one lines are
 * added to (Decision: drop the oldest). Used by the call, usage and failure logs. `cap` is read on every add.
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
export function numberedLog(local: NumberedFolder, prefix: string, cap: () => number, options?: AppendOptions) {
  const generationFile = new RegExp(`^${prefix}\\.(\\d+)\\.jsonl$`);
  const nameOf = (generation: number) => `${prefix}.${generation}.jsonl`;
  function generationsOf(): number[] {
    const numbers = local.list().flatMap((name) => {
      const match = generationFile.exec(name);
      return match ? [Number(match[1])] : [];
    });
    return numbers.sort((first, second) => first - second);
  }
  return {
    append: numberedAppend(local, cap, generationsOf, nameOf, options),
    read: () => readNumbered(local, generationsOf, nameOf),
  };
}

function numberedAppend(
  local: NumberedFolder, cap: () => number, generationsOf: () => number[],
  nameOf: (generation: number) => string, options?: AppendOptions,
): (text: string) => void {
  // The host owns these writes. Recheck disk sizes when either rotation limit is reached.
  let cached: GenerationSize | undefined;
  const sizeOf = (generation: number) => Math.max(0, local.size(nameOf(generation)));

  function placementFor(bytes: number, limit: number): Placement {
    if (cached && !wantsRotation(cached, bytes, limit)) {
      return { target: cached.current, next: { ...cached, size: cached.size + bytes } };
    }
    const generations = generationsOf();
    const current = generations.at(-1) ?? 1;
    const size = sizeOf(current);
    const older = generations.slice(0, -1).reduce((sum, generation) => sum + sizeOf(generation), 0);
    if (!wantsRotation({ current, size, older }, bytes, limit) || !local.createExclusive || !local.remove) {
      return { target: current, next: { current, size: size + bytes, older } };
    }
    try {
      local.createExclusive(nameOf(current + 1));
    } catch (error) {
      if (isKind(error, 'EEXIST')) {
        expected(error, 'EEXIST');
        // Another writer created the next generation before this one could.
        return { target: generationsOf().at(-1) ?? current };
      }
      noted(error, 'rotating the log');
      return { target: current };
    }
    const through = size + bytes > limit ? current : current - 1;
    return {
      target: current + 1,
      next: { current: current + 1, size: bytes, older: through === current ? 0 : size },
      afterAdding: () => dropOlder(local, generations, through, nameOf),
    };
  }

  return (text) => {
    const { target, next, afterAdding } = placementFor(Buffer.byteLength(text), cap());
    // A failed append can leave bytes on disk. Refresh size and placement before trying again.
    cached = undefined;
    local.append(nameOf(target), text, undefined, options);
    if (!afterAdding || afterAdding()) cached = next;
  };
}

/** A file's text, null when it is gone, or why it cannot be read. */
function readOne(local: NumberedFolder, name: string): string | null | { unreadable: string } {
  try {
    return local.read(name);
  } catch (error) {
    return { unreadable: causeOf(error) };
  }
}

/** Read oldest first. A file deleted after it was listed restarts the listing. */
function readNumbered(
  local: NumberedFolder, generationsOf: () => number[], nameOf: (generation: number) => string,
): NumberedText[] {
  for (let attempt = 0; ; attempt++) {
    const names = generationsOf().map(nameOf);
    const texts = names.map((name) => readOne(local, name));
    if (texts.includes(null) && attempt < 3) continue;
    return names.map((name, index) => {
      const read = texts[index];
      const where = index < names.length - 1 ? ` (${name})` : '';
      if (read === null) return { name, text: '', where, unreadable: 'The file was gone when it was read' };
      if (typeof read === 'object') return { name, text: '', where, unreadable: read.unreadable };
      return { name, text: read, where };
    });
  }
}
