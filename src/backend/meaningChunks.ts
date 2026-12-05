/** Collect three-line passages, advancing two lines at a time in one native unit. */
export class MeaningWindow {
  private readonly lines: string[] = [];

  add(line: string): string | undefined {
    this.lines.push(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (this.lines.length < 3) return undefined;
    const passage = this.tail();
    this.lines.splice(0, 2);
    return passage;
  }

  tail(): string | undefined {
    const passage = this.lines.join(' ');
    return passage.trim() ? passage : undefined;
  }
}

export function* meaningWindows(lines: Iterable<string>): Iterable<string> {
  const builder = new MeaningWindow();
  for (const line of lines) {
    const passage = builder.add(line);
    if (passage !== undefined) yield passage;
  }
  const tail = builder.tail();
  if (tail !== undefined) yield tail;
}

/** Walk the extracted lines without holding a second copy of a long unit's line list. */
export function* meaningLines(text: string): Iterable<string> {
  let start = 0;
  for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', start)) {
    yield text.slice(start, newline);
    start = newline + 1;
  }
  yield text.slice(start);
}
