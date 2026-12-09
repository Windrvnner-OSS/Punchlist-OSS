import type { ListRecord } from '../domain/checklist';
import type { Deal, Member, Operation } from '../domain/model';
import type { Failure } from '../domain/result';
import type { Loaded, Services } from '../ports';
import { planBootJournal } from './operationJournal';
import { preferredModel } from './preferredModel';
import { settled as settleResult } from './settled';
import type { State } from './state';
import type { StoreLifetime } from './storeLifetime';

/** Start-up retries at the pace of the offline check. */
const BOOT_RETRY_MS = 10_000;

interface BootHost {
  services: Services;
  get(): State;
  set(state: State): void;
  take(kind: 'deal' | 'firmList' | 'member', loaded: Loaded, into: State): void;
  readPrefs(): State['prefs'];
  watchLocal(): void;
  watchConversations(): void;
  parseOperation(loaded: Loaded): Operation | null;
  isLive(op: Operation): boolean;
  journalReady(recovered: State['ops'], held: string[]): void;
  after: StoreLifetime['after'];
  repeat: StoreLifetime['repeat'];
  netDown(): void;
  netUp(): void;
}

/** Start the session and recover the shared records and journal, with one attempt in flight. */
export class StoreBoot {
  private probe: (() => void) | null = null;

  constructor(private readonly host: BootHost) {}

  private get state(): State { return this.host.get(); }

  startProbe() {
    if (!this.probe) this.probe = this.host.repeat(BOOT_RETRY_MS, () => this.probeOnce());
  }

  cancelProbe() {
    this.probe?.();
    this.probe = null;
  }

  private stopProbe() {
    this.cancelProbe();
    if (this.state.net.down) this.host.set({ ...this.state, net: { ...this.state.net, down: false } });
  }

  private booting?: Promise<void>;
  private probingSession = false;

  /** Boot, Retry and the connection probe share the current attempt (#1739). */
  boot(o: { retry?: boolean } = {}): Promise<void> {
    return this.runBootAttempt(async () => {
      if (o.retry) this.host.set({ ...this.state, boot: { stage: this.state.boot.stage } });
      await this.bootSteps(o);
    });
  }

  private runBootAttempt(work: () => Promise<void>): Promise<void> {
    if (this.booting) return this.booting;
    this.booting = Promise.resolve().then(async () => {
      try {
        await work();
      } catch (e) {
        const message = e instanceof Error && e.message ? e.message : 'Something went wrong while starting';
        this.bootFailed({ kind: 'failed', message });
      }
    }).finally(() => {
      this.booting = undefined;
      this.probingSession = false;
    });
    return this.booting;
  }

  /** The sign-in flow waits for an explicit retry after closing. */
  retryBoot(): Promise<void> {
    if (this.booting && this.probingSession) {
      // A probe cannot ask the user to sign in again. Honor a mounted Retry if the passive read refused.
      return this.booting.then(() => {
        if (this.state.boot.stage === 'session') return this.boot({ retry: true });
      });
    }
    return this.boot({ retry: true });
  }
  private async bootSteps(
    o: { retry?: boolean }, loaded?: Awaited<ReturnType<Services['session']['load']>>,
  ): Promise<void> {
    if ((this.state.boot.stage === 'session' || !this.state.user) && !await this.startSession(o, loaded)) return;
    if (this.state.boot.stage === 'deals' && !await this.startDeals()) return;
    if (this.state.boot.stage === 'journal' && !await this.startJournal()) return;
    this.host.netUp();
  }

  private async startSession(
    options: { retry?: boolean }, loaded?: Awaited<ReturnType<Services['session']['load']>>,
  ): Promise<boolean> {
    const session = loaded ?? await settleResult(() =>
      this.host.services.session.load(options.retry ? { retry: true } : undefined));
    if (!session.ok) return this.stopBoot(session.error);
    const { user, models, defaultModel: sessionDefaultModel } = session.value;
    const prefs = this.host.readPrefs();
    this.host.watchLocal();
    const model = preferredModel(prefs, models, sessionDefaultModel);
    this.host.set({
      ...this.state, user, models, model, sessionDefaultModel, prefs,
      boot: { stage: 'deals' },
    });
    this.host.watchConversations();
    return true;
  }

  private async startDeals(): Promise<boolean> {
    const [deals, lists, members] = await Promise.all([
      settleResult(() => this.host.services.repo.list('deal', '_')),
      settleResult(() => this.host.services.repo.list('firmList')),
      settleResult(() => this.host.services.repo.list('member', '_')),
    ]);
    if (!deals.ok) return this.stopBoot(deals.error);
    if (!members.ok) return this.stopBoot(members.error);
    if (!lists.ok) return this.stopBoot(lists.error);
    const into = {
      ...this.state,
      conflicts: { ...this.state.conflicts },
      deals: {} as Record<string, Deal>,
      firmList: {} as Record<string, ListRecord>,
      members: {} as Record<string, Member>,
    };
    for (const loaded of deals.value) this.host.take('deal', loaded, into);
    for (const loaded of lists.value) this.host.take('firmList', loaded, into);
    for (const loaded of members.value) this.host.take('member', loaded, into);
    this.host.set({
      ...this.state, deals: into.deals, firmList: into.firmList, members: into.members, conflicts: into.conflicts,
      boot: { stage: 'journal' },
    });
    return true;
  }

  private async startJournal(): Promise<boolean> {
    const operations = await settleResult(() => this.host.services.repo.list('op'));
    if (!operations.ok) return this.stopBoot(operations.error);
    const { recovered, fixes, held } = planBootJournal(operations.value, {
      parse: (loaded) => this.host.parseOperation(loaded),
      live: (op) => this.host.isLive(op), now: () => this.host.services.clock.now(),
    });
    if (fixes.length) {
      const saved = await settleResult(() => this.host.services.repo.transaction({ writes: fixes }));
      if (!saved.ok) return this.stopBoot(saved.error);
    }
    this.host.set({ ...this.state, ops: recovered, boot: { stage: 'ready' } });
    this.host.journalReady(recovered, held);
    return true;
  }

  private stopBoot(error: Failure): false {
    this.bootFailed(error);
    return false;
  }

  private bootFailed(err: Failure) {
    if (err.kind === 'unreachable') {
      this.showStartupQuota(err);
      this.host.netDown();
      return;
    }
    this.host.set({ ...this.state, boot: { stage: this.state.boot.stage, error: err.message } });
    // Retry a failed read of the deals or journal at the offline check's pace.
    // Keep the error visible during automatic retries so the startup status does not flicker.
    const waits = this.state.boot.stage === 'deals' || this.state.boot.stage === 'journal';
    if (waits && err.kind === 'failed' && !this.bootRetry) {
      this.bootRetry = this.host.after(BOOT_RETRY_MS, () => {
        this.bootRetry = null;
        const stage = this.state.boot.stage;
        if ((stage === 'deals' || stage === 'journal') && this.state.boot.error) return this.boot();
      }, true);
    }
  }

  /** Keep the cap visible while the existing offline probe retries the session (#450). */
  private showStartupQuota(err: Extract<Failure, { kind: 'unreachable' }>) {
    const { stage, quotaCause } = this.state.boot;
    if (stage !== 'session') return;
    if (err.reason === 'quota') {
      this.host.set({ ...this.state, boot: { stage, error: err.message, quotaCause: err.cause ?? err.message } });
    } else if (quotaCause !== undefined) {
      this.host.set({ ...this.state, boot: { stage } });
    }
  }
  /** the next try at starting, after the deals could not all be read */
  private bootRetry: (() => void) | null = null;

  probeOnce() {
    if (this.booting) return this.booting;
    // After the session step, startup needs only the shared folder.
    if (this.state.boot.stage === 'deals' || this.state.boot.stage === 'journal') return this.boot();
    this.probingSession = this.state.boot.stage === 'session';
    return this.runBootAttempt(() => this.probeSession());
  }

  private async probeSession() {
    const r = await settleResult(() => this.host.services.session.load());
    if (!r.ok) {
      // Only a refusal at the session step replaces the offline bar with the sign-in Retry.
      if (this.state.boot.stage === 'session' && this.state.net.down) {
        if (r.error.kind !== 'unreachable') this.stopProbe();
        this.bootFailed(r.error);
      }
      return;
    }
    if (this.state.boot.stage !== 'ready') await this.bootSteps({}, r);
    else this.host.netUp();
  }
}
