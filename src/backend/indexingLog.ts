import type { Listed } from './documents';

export function indexLog(
  found: readonly { files: Listed[]; shut: string[] }[],
  skipped: { unread: string[]; unpaged: string[]; wordless: string[] },
  indexed: number,
  unpaged: number,
): string[] {
  const plural = (count: number, noun: string) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
  const named = (list: string[]) =>
    `: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;
  const shut = found.flatMap((folder) => folder.shut);
  // Empty files are named here unless they were already named as unread.
  const notRead = new Set(skipped.unread);
  const empty = found.flatMap((folder) => folder.files
    .filter((file) => !file.size && !file.unreadable && !notRead.has(file.rel)).map((file) => file.rel));
  const { unread, wordless } = skipped;
  const log = [`Indexed ${plural(indexed, 'file')}`];
  if (empty.length) {
    log.push(`${plural(empty.length, 'file')} ${empty.length === 1 ? 'is' : 'are'} empty${named(empty)}`);
  }
  if (shut.length) log.push(`${plural(shut.length, 'folder')} could not be opened${named(shut)}`);
  if (unread.length) log.push(`${plural(unread.length, 'file')} could not be read${named(unread)}`);
  if (unpaged) {
    log.push(`${plural(unpaged, 'file')} could not be turned into pages and ${unpaged === 1 ? 'was' : 'were'}`
      + ` not indexed${named(skipped.unpaged)}`);
  }
  if (wordless.length) {
    log.push(`${plural(wordless.length, 'file')} ${wordless.length === 1 ? 'has' : 'have'} no readable text`
      + ` and can be found by name only${named(wordless)}`);
  }
  return log;
}
