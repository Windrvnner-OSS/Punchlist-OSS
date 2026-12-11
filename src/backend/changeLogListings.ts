import type { RecordKind } from '../domain/model';
import { recKey, type RecState } from './changeLines';

export type FiledRecord = { kind: RecordKind; id: string; first: string; order: number };
type DraftAnswerIndex = { dirty: Set<string>; candidates: Set<string> };

export function byFirstFiled(left: { first: string }, right: { first: string }): number {
  return left.first < right.first ? -1 : left.first > right.first ? 1 : 0;
}

/** Cached subsets of a deal's filing index, ordered like the full listing. */
export class ChangeLogListings {
  private readonly draftAnswers = new Map<string, DraftAnswerIndex>();
  private readonly sortedFamilyLinks = new Map<string, string[]>();

  constructor(private readonly state: (kind: RecordKind, id: string) => RecState) {}

  purgeDraftAnswers(dealId: string) {
    this.draftAnswers.delete(dealId);
  }

  invalidateFamilyLinks(dealId: string) {
    this.sortedFamilyLinks.delete(dealId);
  }

  invalidate(key: string, deals: ReadonlySet<string> | undefined) {
    if (!key.startsWith('question/')) return;
    const id = key.slice('question/'.length);
    for (const dealId of deals ?? []) this.draftAnswers.get(dealId)?.dirty.add(id);
  }

  /** #1802: Link reads need only the family links, in the same filing order as the full deal index. */
  familyLinkIds(dealId: string, entries: ReadonlyMap<string, FiledRecord> | undefined): string[] {
    let ids = this.sortedFamilyLinks.get(dealId);
    if (!ids) {
      if (!entries) return [];
      const links = [...entries.values()].filter(({ kind }) => kind === 'familyLink');
      links.sort(byFirstFiled);
      ids = links.map(({ id }) => id);
      this.sortedFamilyLinks.set(dealId, ids);
    }
    return ids.filter((id) => this.state('familyLink', id).heads.some((version) => !version.del));
  }

  /** #1571: Drafts search earlier answers, without rebuilding the whole Q&A index on every request. */
  draftAnswerIds(dealId: string, filed: ReadonlyMap<string, FiledRecord> | undefined): string[] {
    if (!filed) return [];
    let answers = this.draftAnswers.get(dealId);
    if (!answers) {
      const questions = [...filed.values()].filter(({ kind }) => kind === 'question');
      answers = { dirty: new Set(questions.map(({ id }) => id)), candidates: new Set() };
      this.draftAnswers.set(dealId, answers);
    }
    for (const id of answers.dirty) {
      const { heads } = this.state('question', id);
      const status = (heads[0]?.data as { status?: unknown } | undefined)?.status;
      // The same head supplies the data in the full listing, including when a version choice is open.
      if ((status === 'answered' || status === 'closed') && heads.some((head) => !head.del)) {
        answers.candidates.add(id);
      } else {
        answers.candidates.delete(id);
      }
    }
    answers.dirty.clear();
    const candidates = [...answers.candidates].map((id) => filed.get(recKey('question', id))!);
    candidates.sort((left, right) => byFirstFiled(left, right) || left.order - right.order);
    return candidates.map(({ id }) => id);
  }
}
