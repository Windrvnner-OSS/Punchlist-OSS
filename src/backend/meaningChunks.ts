/** Yield three-line passages from one native extraction unit. */
export function* meaningWindows(lines: Iterable<string>): Iterable<string> {
  const window: string[] = [];
  for (const line of lines) {
    window.push(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (window.length === 3) {
      const passage = window.join(' ');
      if (passage.trim()) yield passage;
      window.splice(0, 2);
    }
  }
  const tail = window.join(' ');
  if (tail.trim()) yield tail;
}
