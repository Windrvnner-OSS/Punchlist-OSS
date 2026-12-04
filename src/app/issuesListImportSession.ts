import { errorText } from '../domain/result';
import {
  keptIssuesList, keptIssuesPaste, keepIssuesPaste, readIssuesList, readPastedIssuesList, reviewIssuesList,
  submitIssuesList, type IssuesListKept,
} from './issuesList';
import { dropImport, importKey, keepImport } from './keptImports';
import { pastedLineCount } from './listRead';
import type { Store } from './store';
import { importChanged, importUpdated, WindowImportForm } from './windowImportForm';

type Reader = (current: () => boolean) => ReturnType<typeof readIssuesList>;

function reviewView(
  state: ReturnType<Store['get']>, dealId: string, { list, kept }: IssuesListKept,
) {
  const { shown, raised, fresh, input } = reviewIssuesList(state, dealId, list, kept);
  const { points } = list;
  return {
    input,
    raised: raised.map((at) => {
      const target = shown[at]!;
      const point = points[at];
      if (typeof target === 'number') {
        const joined = points[target];
        return { at, point, label: 'Joins', words: `#${joined.n} ${joined.title}` };
      }
      const label = target.status === 'closed' ? 'Joins closed finding' : 'Joins';
      return { at, point, label, words: target.title };
    }),
    fresh: fresh.map((at) => ({ at, point: points[at] })),
    numberWidth: Math.min(6, points.reduce((max, point) => Math.max(max, point.n.length), 1)),
    hasKept: kept.size > 0,
  };
}

// #1739: This session owns the displayed issues review, its choices and the retained import.
export class IssuesListImportSession {
  private readonly key: string;
  private readonly stop: () => void;
  private generation = 0;
  private pickVersion = 0;
  private live = true;
  private draft: IssuesListKept | null;
  private paste: string;
  private busy: '' | 'reading' | 'importing' = '';
  private error = '';
  readonly form: WindowImportForm<ReturnType<IssuesListImportSession['view']>>;

  constructor(private store: Store, private dealId: string, private fresh: boolean, private active: () => boolean) {
    this.key = importKey.issues(dealId);
    this.draft = fresh ? null : keptIssuesList(this.key);
    this.paste = fresh ? '' : keptIssuesPaste(this.key);
    this.form = new WindowImportForm(this.view());
    let findings = store.get().findings;
    this.stop = store.subscribe((state) => {
      if (state.findings === findings) return;
      findings = state.findings;
      this.publish();
    });
  }

  private view() {
    const { draft, paste, busy, error } = this;
    const review = draft && reviewView(this.store.get(), this.dealId, draft);
    return {
      list: draft?.list ?? null, kept: draft?.kept ?? new Set<number>(), review, paste, busy, error,
      lines: pastedLineCount(paste), pick: this.pickVersion,
    };
  }

  private publish() {
    if (this.live) this.form.publish(this.view());
  }

  current() {
    return this.live && this.active() && !!this.store.get().deals[this.dealId];
  }

  dispose() {
    this.live = false;
    this.stop();
  }

  // #1739: A picker can replace a pending read only while the same pick step is still displayed.
  acceptsPick(pick: number) {
    return !this.draft && pick === this.pickVersion;
  }

  setPaste(text: string) {
    this.paste = text;
    keepIssuesPaste(this.key, text, this.fresh);
    this.publish();
  }

  readFile(file: File) {
    return this.read(file.name, (current) => readIssuesList(this.store, this.dealId, file, current));
  }

  readPaste() {
    const text = this.paste;
    return this.read('the pasted list', (current) => readPastedIssuesList(this.store, this.dealId, text, current));
  }

  private async read(name: string, reader: Reader) {
    const mine = ++this.generation;
    const current = () => this.current() && mine === this.generation;
    this.busy = 'reading';
    this.error = '';
    this.publish();
    try {
      const read = await reader(current);
      if (!current() || !read) return;
      if (!read.ok) this.error = `Couldn’t read ${name}: ${read.error.message}`;
      else {
        this.draft = { list: read.value, kept: new Set() };
        keepImport(this.key, this.draft);
      }
    } catch (error) {
      if (current()) this.error = `Couldn’t read ${name}: ${errorText(error)}`;
    } finally {
      if (current()) {
        this.busy = '';
        this.publish();
      }
    }
  }

  keep(version: number, at: number, checked: boolean) {
    const { view } = this.form.current;
    if (!this.draft || version !== this.form.current.version || this.busy
      || !view.review?.raised.some((row) => row.at === at)) return importChanged();
    const kept = new Set(this.draft.kept);
    if (checked) kept.add(at);
    else kept.delete(at);
    this.draft = { ...this.draft, kept };
    keepImport(this.key, this.draft);
    this.publish();
    return importUpdated();
  }

  change() {
    if (this.busy === 'importing') return;
    this.clear();
  }

  startOver() {
    if (this.busy === 'importing') return;
    dropImport(this.key);
    this.paste = '';
    this.clear();
  }

  private clear() {
    this.generation++;
    this.pickVersion++;
    this.draft = null;
    this.busy = '';
    this.error = '';
    this.publish();
  }

  close() {
    if (this.busy === 'importing') return;
    this.dispose();
    this.store.ui({ dialog: null });
  }

  async submit(version: number) {
    const { view } = this.form.current;
    if (!this.draft || version !== this.form.current.version || this.busy || !view.review) return importChanged();
    const draft = this.draft;
    const { input } = view.review;
    this.busy = 'importing';
    this.error = '';
    this.publish();
    try {
      const result = await submitIssuesList(
        this.store, this.key, { dealId: this.dealId, list: draft.list, points: input },
        () => this.draft, () => this.current(),
      );
      if (!result.ok) {
        this.error = `Couldn’t import: ${result.error.message}`;
        return result;
      }
      if (this.current()) this.store.ui({ dialog: null });
      this.dispose();
      return importUpdated();
    } finally {
      this.busy = '';
      this.publish();
    }
  }
}
