/**
 * Questions the person pasted into a deal's chat, added by the chat model's tool. The model only proposes texts; code
 * takes a text only if it is, character for character, in a message the person wrote in this conversation, once for
 * each time they wrote it. Taken texts are held until the answer is done and then added as one import with one Undo,
 * so a run that fails part way adds nothing and two identical questions of one paste are never merged into one.
 */
import { ImportQuestions, importMatches } from './commands/importQuestions';
import type { Store } from './store';
import type { ImportRow } from '../domain/importExport';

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

  /** take a text from the first message that still holds it somewhere nothing was taken yet; false when none does */
  claim(text: string): boolean {
    if (!text.trim()) return false;
    for (const [which, message] of this.said.entries()) {
      const at = this.freeSpot(which, message, text);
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
const questionRow = (text: string): ImportRow => ({
  n: null, text, askedBy: '', received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '',
  status: '',
});

/** one answer's tool: checks the texts the model gives, holds those taken, and adds them once the answer is done */
export class QuestionAdder {
  private readonly claims: Claims;
  private readonly taken: string[] = [];

  /** `said`: what the person wrote in this conversation, this message last; `key`: names the answer */
  constructor(
    private readonly store: Store,
    private readonly dealId: string,
    said: string[],
    private readonly key: string,
  ) {
    this.claims = new Claims(said);
  }

  /** what the tool tells the model: counts and what is left of the paste, never a question's words */
  add(raw: unknown): string {
    const readOnly = this.store.readOnly();
    if (readOnly) return `The Q&A log cannot be changed now: ${readOnly}.`;
    const texts = (raw as { questions?: unknown } | null)?.questions;
    if (!Array.isArray(texts)) return 'Give "questions": a list of the questions, each exactly as the person wrote it.';
    const refused: number[] = [];
    const batch: string[] = [];
    for (const [at, text] of texts.entries()) {
      if (typeof text === 'string' && this.claims.claim(text)) batch.push(text);
      else refused.push(at + 1);
    }
    this.taken.push(...batch);
    return `This batch: accepted ${batch.length}, refused ${refused.length}${this.where(refused)}. `
      + `A question is taken only exactly as the person wrote it, once for each time they wrote it. `
      + `${this.alreadyIn(batch)}${this.taken.length} are held in all, to be added when you answer. `
      + `${this.claims.left()} characters of the paste are not yet in any question.`;
  }

  /** where the refused entries of a batch stood, counting from 1, so that the model can send them again right */
  private where(refused: number[]): string {
    return refused.length ? ` (entries ${refused.join(', ')})` : '';
  }

  /** how many of a batch match a question the log already holds, which the import will not add again */
  private alreadyIn(batch: string[]): string {
    const matched = importMatches(this.store.get(), this.dealId, 'merge', batch.map(questionRow), []).size;
    if (!matched) return '';
    return `${matched} of them ${matched === 1 ? 'is' : 'are'} already in the log and will not be added again. `;
  }

  /** add everything held, as one import; nothing held adds nothing */
  async finish() {
    if (!this.taken.length) return { ok: true as const, value: { opId: '' } };
    return this.store.dispatch(ImportQuestions, {
      dealId: this.dealId, mode: 'merge', rows: this.taken.map(questionRow), answerResponded: false, accepted: [],
    }, { idempotencyKey: `chat-add-questions:${this.key}` });
  }
}
