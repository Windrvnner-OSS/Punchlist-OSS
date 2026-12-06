export function indexLog(
  found: readonly { shut: string[] }[],
  skipped: { empty: string[]; unread: string[]; unpaged: string[]; wordless: string[] },
  indexed: number,
): string[] {
  const plural = (count: number, noun: string) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
  const named = (list: string[]) => `: ${list.join(', ')}`;
  const shut = found.flatMap((folder) => folder.shut);
  const { empty, unread, unpaged, wordless } = skipped;
  const log = [`Indexed ${plural(indexed, 'file')}`];
  if (empty.length) {
    log.push(`${plural(empty.length, 'file')} ${empty.length === 1 ? 'is' : 'are'} empty${named(empty)}`);
  }
  if (shut.length) log.push(`${plural(shut.length, 'folder')} could not be opened${named(shut)}`);
  if (unread.length) log.push(`${plural(unread.length, 'file')} could not be read${named(unread)}`);
  if (unpaged.length) {
    const were = unpaged.length === 1 ? 'was' : 'were';
    const failed = plural(unpaged.length, 'file');
    log.push(`${failed} could not be turned into pages and ${were} not indexed${named(unpaged)}`);
  }
  if (wordless.length) {
    log.push(`${plural(wordless.length, 'file')} ${wordless.length === 1 ? 'has' : 'have'} no readable text`
      + ` and can be found by name only${named(wordless)}`);
  }
  return log;
}
