import type { AiSignIn } from '../ports';
import { readSignInRevision } from './actions/signIn';
import type { State } from './state';

type SignInView = NonNullable<State['signin']>;

interface SignInSession {
  signin(): AiSignIn | undefined;
  state(): Pick<State, 'signin' | 'models' | 'user'>;
  publish(status: SignInView): void;
  reload(): Promise<boolean>;
}

/** Keep sign-in status and the Store session in step without admitting writes under the previous account. */
export class StoreSignIn {
  private looking?: Promise<void>;
  private reloading?: Promise<void>;
  private loadedRevision?: number;
  private latestRevision?: number;

  constructor(private readonly session: SignInSession) {}

  /** #1739: A completed login must be visible to the next command, without waiting for the polling interval. */
  async refresh() {
    await this.looking;
    await this.look();
    while (this.reloading) await this.reloading;
  }

  look() {
    if (!this.looking) {
      this.looking = this.observe().catch(() => undefined).finally(() => { this.looking = undefined; });
    }
    return this.looking;
  }

  private async observe() {
    const result = await readSignInRevision(this.session.signin());
    if (!result.ok) return;
    const was = this.session.state().signin;
    const { signedIn, sso, apiKey, revision } = result.value;
    const next = { ...was, out: !signedIn, sso, apiKey };
    if (!was || was.out !== next.out || was.sso !== next.sso || was.apiKey !== next.apiKey) {
      this.session.publish(next);
    }
    if (signedIn) this.reload(revision);
  }

  private reload(revision: number | undefined) {
    this.latestRevision = revision;
    if (this.reloading) return;
    const { models, user } = this.session.state();
    if (this.loadedRevision === undefined && models.length > 0) {
      this.loadedRevision = revision;
      return;
    }
    const changed = revision !== undefined && revision !== this.loadedRevision;
    if (!changed && (models.length || !user)) return;
    if (changed) this.markStale(true);
    this.reloading = this.session.reload()
      .then((loaded) => { if (loaded) this.loadedRevision = revision; })
      .catch(() => undefined)
      .finally(() => this.reloadFinished(revision));
  }

  /** A new sign-in can arrive during a reload. Do not make the older session writable in that case. */
  private reloadFinished(revision: number | undefined) {
    this.reloading = undefined;
    if (this.latestRevision !== revision) {
      this.reload(this.latestRevision);
      return;
    }
    if (this.loadedRevision === revision) this.markStale(false);
  }

  private markStale(stale: boolean) {
    const { signin } = this.session.state();
    if (signin && !!signin.stale !== stale) this.session.publish({ ...signin, stale });
  }
}
