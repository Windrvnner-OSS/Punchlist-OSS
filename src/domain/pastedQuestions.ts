/**
 * Questions the person pasted into a deal's chat, which the chat model proposes as texts. A text is taken only if it is,
 * character for character, in a message the person wrote in the conversation, once for each time they wrote it, so the
 * model can never change, merge or invent a question. What is taken is held and added when the answer is done, as one
 * import (app/pastedQuestions.ts).
 */
import { appendAll } from './appendAll';
import type { ImportRow } from './importExport';
import { matchQuestions, type MatchQuestion } from './qaMatch';

/** the places of the person's messages that taken texts cover, so each text is taken from a place of its own */
export class Claims {
  private readonly covered: Uint8Array[];
  private readonly touched: boolean[];
  private readonly cursor: number[];

  constructor(private readonly said: string[]) {
    this.covered = said.map((message) => new Uint8Array(message.length));
    this.touched = said.map(() => false);
    this.cursor = said.map(() => 0);
  }

  /** take a text from the latest message that still holds it somewhere nothing was taken yet; false when none does */
  claim(text: string): boolean {
    if (!text.trim()) return false;
    for (let which = this.said.length - 1; which >= 0; which--) {
      const at = this.freeSpot(which, this.said[which], text);
      if (at < 0) continue;
      this.covered[which].fill(1, at, at + text.length);
      this.touched[which] = true;
      this.cursor[which] = at + text.length;
      return true;
    }
    return false;
  }

  /**
   * How many characters, spaces and line breaks aside, of the messages something was taken from no text covers; while
   * nothing has been taken, the latest message is the paste.
   */
  left(): number {
    let count = 0;
    const none = !this.touched.some(Boolean);
    for (const [which, message] of this.said.entries()) {
      if (none ? which !== this.said.length - 1 : !this.touched[which]) continue;
      for (let at = 0; at < message.length; at++) {
        if (!this.covered[which][at] && /\S/.test(message[at])) count++;
      }
    }
    return count;
  }

  /** where the text stands uncovered in a message, looking on from the last place taken, then from the start */
  private freeSpot(which: number, message: string, text: string): number {
    for (const from of [this.cursor[which], 0]) {
      for (let at = message.indexOf(text, from); at >= 0; at = message.indexOf(text, at + 1)) {
        if (this.isFree(which, at, text.length)) return at;
      }
    }
    return -1;
  }

  private isFree(which: number, at: number, length: number): boolean {
    return !this.covered[which].subarray(at, at + length).some(Boolean);
  }
}

/** a question as the log takes it from nothing but its text: no number, sender or other column is made up */
export const questionRow = (text: string): ImportRow => ({
  n: null, text, askedBy: '', received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '',
  status: '',
});

/** the texts the model has proposed so far in one answer, checked against what the person wrote */
export class PastedQuestions {
  /** the texts taken, in order */
  readonly taken: string[] = [];
  private readonly claims: Claims;
  /** how many taken texts match a question of the log, as far as earlier batches have told the model */
  private counted = 0;

  /** `said`: what the person wrote in this conversation, this message last; `log`: the deal's questions as they stand */
  constructor(said: string[], private readonly log: MatchQuestion[]) {
    this.claims = new Claims(said);
  }

  /** what the tool tells the model: counts and where the refused entries stood, never a question's words */
  add(raw: unknown): string {
    const texts = (raw as { questions?: unknown } | null)?.questions;
    if (!Array.isArray(texts)) return 'Give "questions": a list of the questions, each exactly as the person wrote it.';
    const refused: number[] = [];
    const batch: string[] = [];
    for (const [at, text] of texts.entries()) {
      if (typeof text === 'string' && this.claims.claim(text)) batch.push(text);
      else refused.push(at + 1);
    }
    appendAll(this.taken, batch);
    return `This batch: accepted ${batch.length}, refused ${refused.length}${this.where(refused)}. `
      + 'A question is taken only exactly as the person wrote it, once for each time they wrote it. '
      + `${this.alreadyIn()}${this.taken.length} are held in all, to be added when you answer. `
      + `${this.claims.left()} characters of the paste are not yet in any question.`;
  }

  /** where the refused entries of a batch stood, counting from 1, so that the model can send them again right */
  private where(refused: number[]): string {
    return refused.length ? ` (entries ${refused.join(', ')})` : '';
  }

  /**
   * How many more questions of the batch match one the log already holds, which the import will not add again. The
   * import matches every taken text together and uses each question of the log once, so the count is of all taken
   * texts, less what the earlier batches already counted.
   */
  private alreadyIn(): string {
    const matched = matchQuestions(this.taken.map(questionRow), [this.log]).size;
    const more = matched - this.counted;
    this.counted = matched;
    if (!more) return '';
    return `${more} of them ${more === 1 ? 'is' : 'are'} already in the log and will not be added again. `;
  }
}

/** what the person wrote in a conversation, this message last: the texts the model may take as questions */
export const personWrote = (history: { role: 'me' | 'ai'; text: string }[], message: string): string[] =>
  [...history.filter((m) => m.role === 'me').map((m) => m.text), message];
