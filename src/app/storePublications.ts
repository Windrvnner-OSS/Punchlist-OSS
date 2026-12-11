import type { State } from './state';

export type QuestionPublication = { before: State; questions: readonly string[] };
type Listener = (state: State) => void;
type QuestionListener = (state: State, change?: QuestionPublication) => void;

export class StorePublications {
  private readonly listeners = new Set<Listener>();
  private readonly questionListeners = new Set<QuestionListener>();

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Observe state publications with receipt hints when available. */
  readonly subscribeQuestionChanges = (listener: QuestionListener): (() => void) => {
    this.questionListeners.add(listener);
    return () => this.questionListeners.delete(listener);
  };

  publish(next: State, before: State, questions?: readonly string[]) {
    const change = questions && { before, questions };
    for (const listener of this.questionListeners) listener(next, change);
    for (const listener of this.listeners) listener(next);
  }

  clear() {
    this.listeners.clear();
    this.questionListeners.clear();
  }
}
