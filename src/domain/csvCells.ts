/**
 * The one CSV splitter: `parseCsv` and the streaming file reader both run on it. It reads text a piece at a time
 * (quotes, doubled quotes, commas, line breaks) and hands each cell over as it ends, so a caller that keeps nothing
 * holds only the cell being read. A cell's `quoted` tells the caller whether it was written in quotes.
 */
export class CsvCells {
  private field = '';
  private wasQuoted = false;        // the cell being read has had quotes
  private cellsInRow = 0;
  private readonly scan = new QuoteScan();
  // the last character outside quotes was a carriage return: a line feed after it is the same break
  private returned = false;

  constructor(
    private readonly onCell: (cell: string, quoted: boolean) => void,
    private readonly onRow: () => void = () => {},
    private readonly preserveLineBreaks = false,
  ) {}

  /** the next piece of the file's text */
  push(text: string): void {
    for (const c of text) this.take(c);
  }

  /** the text has ended: what is left of the last cell and row is theirs */
  end(): void {
    if (this.field || this.cellsInRow || this.wasQuoted) {
      this.endCell();
      this.onRow();
    }
  }

  private take(c: string): void {
    const insideQuotes = this.scan.quoted;
    const part = this.scan.step(c);
    if (part === 'open') this.openQuote();
    else if (part === 'doubled') this.field += '"';
    else if (part === 'text') this.takeText(c, insideQuotes);
  }

  // a quote opening a cell ends the run of line-break characters: a line feed after its closing quote is a new row
  private openQuote(): void {
    this.wasQuoted = true;
    this.returned = false;
  }

  private takeText(c: string, insideQuotes: boolean): void {
    if (insideQuotes) {
      this.field += c;
      return;
    }
    const secondOfBreak = this.returned && c === '\n';
    this.returned = c === '\r';
    if (secondOfBreak) return;
    if (c === ',') {
      this.endCell();
    } else if (c === '\n' || c === '\r') {
      this.endCell();
      this.cellsInRow = 0;
      this.onRow();
    } else {
      this.field += c;
    }
  }

  private endCell(): void {
    const text = this.preserveLineBreaks ? this.field : this.field.replace(/\r\n?/g, '\n');
    this.onCell(text, this.wasQuoted);
    this.field = '';
    this.wasQuoted = false;
    this.cellsInRow++;
  }
}

/** what one character is: a quote that opens or closes a quoted cell, the second quote of a doubled one, or text */
export type CsvPart = 'open' | 'close' | 'doubled' | 'text';

/**
 * The one rule for quotes in raw CSV text, used by the reader (`CsvCells`) and the in-place writer: a quote opens a
 * quoted cell only at the start of a cell, or right after a closing quote (a doubled quote). Anywhere else it is text,
 * as in 12" pipe. Ask `quoted` before giving a character to `step`: it says whether the character is inside quotes.
 */
export class QuoteScan {
  quoted = false;
  private atStart = true;
  private justClosed = false;

  step(c: string): CsvPart {
    const afterClose = this.justClosed;
    this.justClosed = false;
    if (this.quoted) {
      if (c !== '"') return 'text';
      this.quoted = false;
      this.justClosed = true;
      return 'close';
    }
    if (c === '"' && afterClose) {
      this.quoted = true;
      return 'doubled';
    }
    if (c === '"' && this.atStart) {
      this.quoted = true;
      this.atStart = false;
      return 'open';
    }
    this.atStart = c === ',' || c === '\n' || c === '\r';
    return 'text';
  }
}
