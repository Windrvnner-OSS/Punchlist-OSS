import type { Folder } from './logRepository';

/** The folder operations a numbered log needs; rotation also needs `createExclusive` and `remove`. */
export type NumberedFolder = Pick<Folder, 'append' | 'read' | 'list' | 'size'>
  & Partial<Pick<Folder, 'remove'>> & { createExclusive?(name: string): void };

/** One file's text, with the label a damaged line in it is reported under (empty for the newest file). */
export interface NumberedText { name: string; text: string; where: string }

/** Where a run goes, and what to do once it has been added. */
interface Placement { target: string; afterAdding?: () => void }

/**
 * A log kept as numbered files `<prefix>.<n>.jsonl` in a PC's local folder; the highest number is the one lines are
 * added to (Decision: drop the oldest). Used by the usage log and the failure log. `cap` is read on every add.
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

  const sizeOf = (generation: number) => Math.max(0, local.size(nameOf(generation)));

  /**
   * Where the next run goes. Once the newest file would pass half the cap, or all the files would pass the cap, a
   * newer file is created exclusively, so of several processes that decide together exactly one succeeds and the
   * others add to its file. Only after the run is in the new file are the older files deleted: every file but the
   * previous one, which goes too when it and the new run together pass the cap. A deletion therefore never touches a
   * file anyone is still choosing to add to (the previous one, dropped only for a run that large, is the exception),
   * and a run that cannot be added deletes nothing. Nothing is rewritten. A folder that cannot create exclusively or
   * remove keeps one growing file.
   */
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
    } catch {
      return { target: nameOf(generationsOf().at(-1) ?? current) }; // another process rotated first
    }
    const through = size + runSize > limit ? current : current - 1;
    return { target: nameOf(current + 1), afterAdding: () => dropOlder(generations, through) };
  }

  /** Deletes every file numbered up to `through`; one that cannot be deleted is deleted by a later rotation. */
  function dropOlder(generations: number[], through: number): void {
    for (const generation of generations.filter((number) => number <= through)) {
      try {
        local.remove?.(nameOf(generation));
      } catch { /* a later rotation deletes it */ }
    }
  }

  return {
    /** Add `text` (whole lines) to the newest file, rotating first when it is due. */
    append(text: string): void {
      const { target, afterAdding } = placementFor(text);
      local.append(target, text);
      afterAdding?.();
    },
    /** Every file's text, oldest first. A file deleted by a rotation after it was listed makes the listing start over. */
    read(): NumberedText[] {
      for (let attempt = 0; ; attempt++) {
        const generations = generationsOf();
        const texts = generations.map((generation) => local.read(nameOf(generation)));
        if (texts.includes(null) && attempt < 3) continue;
        return generations.map((generation, index) => ({
          name: nameOf(generation),
          text: texts[index] ?? '',
          where: index < generations.length - 1 ? ` (${nameOf(generation)})` : '',
        }));
      }
    },
  };
}
