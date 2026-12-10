import { chained } from '../domain/errors';
import { samePerson } from '../domain/names';
import { errorChainTextWithModel } from '../domain/result';
import { noted } from '../ports/errorNotes';
import type {
  ConversationDelivery, ConversationFollowUp, FollowUpOutcome, FollowUpStatus,
} from '../ports/conversations';
import { PendingSaves, type PendingSave } from './pendingSaves';
import type { SealedSave } from './sealedSave';
import { SharedFolderAdapter } from './sharedFolderAdapter';
import { VerifiedSaveCache } from './verifiedSaveCache';
import { conversationRows, readConversation } from './conversationSave';

export type ConversationFolders = {
  local: ConstructorParameters<typeof PendingSaves>[0];
  shared: ConstructorParameters<typeof SharedFolderAdapter>[0];
  binding: string;
  install?: { id: string; owns: () => boolean };
};
type Placement = ReturnType<SharedFolderAdapter['save']>;

/** Folder confirmation is exactly the adapter's verified, flushed readback in this slice. */
function deliveryConfirmed(result: Placement): boolean {
  return result.status === 'committed';
}

export class ConversationDeliveryLog {
  private readonly pending: PendingSaves;
  private readonly adapter: SharedFolderAdapter;
  private readonly localSaves = new Map<string, PendingSave>();
  private readonly unsettled = new Map<string, { id: string; by: string; cause?: string }>();
  private incomplete = false;
  private readonly readFailures = new Set<string>();

  private readonly checkedFollowUps = new Set<string>();
  private readonly finishedFollowUps = new Set<string>();
  private readonly followUpsBySave = new Map<string, ConversationFollowUp & { by: string }>();

  constructor(private readonly folders: ConversationFolders) {
    const binding = JSON.stringify(['conversation', folders.binding]);
    this.pending = new PendingSaves(folders.local, binding);
    this.adapter = new SharedFolderAdapter(folders.shared, this.pending, (save) => this.ownsFollowUp(save),
      new VerifiedSaveCache(folders.local, binding));
  }

  commit(save: SealedSave, by: string) {
    const local = this.pending.freeze(save);
    this.localSaves.set(save.saveId, local);
    this.rememberFollowUp(local);
    this.place(local, by);
  }

  private place(local: PendingSave, by: string) {
    const id = local.sealed.saveId;
    try {
      const result = this.adapter.checkNow(id);
      this.localSaves.set(id, result.save);
      if (deliveryConfirmed(result)) this.unsettled.delete(id);
      else this.unsettled.set(id, { id, by, cause: errorChainTextWithModel(result.error) });
    } catch (error) {
      const cause = chained(`Checking delivery for ${id}`, error);
      this.unsettled.set(id, { id, by, cause: errorChainTextWithModel(cause) });
      noted(cause, 'sharing a locally committed conversation');
    }
  }

  discoverPeerSaves(known: (digest: string) => boolean) {
    const saves = this.adapter.discoverPublished('conversation', known);
    for (const { error, name } of this.adapter.readEvidence()) noted(error, `discovering conversation save ${name}`);
    return saves;
  }

  refresh(explicit = false): SealedSave[] {
    const view = this.adapter.poll();
    this.incomplete = view.incomplete || view.evidence.length > 0;
    this.readFailures.clear();
    for (const { error, name } of view.evidence) noted(error, `checking conversation delivery ${name}`);
    for (const save of this.readLocalSaves()) {
      if (save.sealed.kind !== 'conversation') continue;
      this.localSaves.set(save.sealed.saveId, save);
      this.rememberFollowUp(save);
      this.rememberDelivery(save, explicit);
    }
    return [...view.records, ...[...this.localSaves.values()].map((save) => save.sealed)];
  }

  private readLocalSaves() {
    return this.pending.list((name, error) => {
      this.readFailures.add(errorChainTextWithModel(error));
      noted(error, `opening conversation save ${name}`);
    });
  }

  private rememberDelivery(save: PendingSave, explicit: boolean) {
    const id = save.sealed.saveId;
    if (save.status === 'committed') {
      this.unsettled.delete(id);
      return;
    }
    try {
      const { by } = readConversation(save.sealed);
      // Poll already recovered retryable saves. A proved refusal needs Check now.
      if (explicit) this.place(save, by);
      else this.unsettled.set(id, { id, by, cause: save.cause });
    } catch (error) {
      noted(error, `reading delivery for conversation save ${id}`);
    }
  }

  private ownsFollowUp(save: PendingSave) {
    const install = this.folders.install;
    return !!install?.owns() && readConversation(save.sealed).followUp?.install === install.id;
  }

  private rememberFollowUp(save: PendingSave) {
    const { sealed } = save;
    if (!this.folders.install || this.checkedFollowUps.has(sealed.sealedDigest)) return;
    this.checkedFollowUps.add(sealed.sealedDigest);
    try {
      const { by, followUp } = readConversation(sealed);
      const [row] = conversationRows(sealed, by);
      if (!followUp || !row || !('message' in row) || !row.replaces || row.message.state !== 'done') return;
      this.followUpsBySave.set(sealed.saveId, {
        by, id: sealed.saveId, key: sealed.scope, input: followUp, replaces: row.replaces,
        message: { ...row.message, event: row.event },
      });
    } catch (error) {
      noted(error, `reading conversation follow-ups for ${sealed.saveId}`);
    }
  }

  followUps(person: string) {
    return [...this.followUpsBySave.values()].filter(({ by }) => samePerson(by, person));
  }

  followUpStatus(id: string, effect: string): FollowUpStatus {
    const key = JSON.stringify([id, effect]);
    if (this.finishedFollowUps.has(key)) return { kind: 'done' };
    const status = this.adapter.effectStatus(id, effect);
    if (status.kind === 'done') this.finishedFollowUps.add(key);
    return status;
  }

  async dispatchFollowUp(
    person: string, id: string, effect: string, run: () => Promise<FollowUpOutcome>, ready: () => boolean,
  ) {
    const job = this.followUpsBySave.get(id);
    return !!job && samePerson(job.by, person) && this.adapter.dispatchFollowUp(id, effect, run, ready);
  }

  status(person: string): ConversationDelivery {
    const pending = [...this.unsettled.values()].filter(({ by }) => samePerson(by, person))
      .map(({ id, cause }) => ({ id, cause }));
    const shared = this.adapter.readEvidence().map(({ error }) => errorChainTextWithModel(error));
    const causes = [...new Set([...shared, ...this.readFailures])];
    return {
      pending, incomplete: this.incomplete || causes.length > 0,
      ...(causes.length ? { causes } : {}),
    };
  }
}
