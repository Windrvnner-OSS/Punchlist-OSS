import type { RecordKind } from '../domain/model';
import type { RecState } from './changeLines';

/** Keep sync attention current without revisiting every previously edited record on every commit. */
export class ChangeLogAttention {
  private readonly ordered = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private readonly clashes = new Map<string, RecState>();

  firstVersion(key: string) {
    this.ordered.set(key, this.ordered.size);
  }

  changed(key: string, versions: number) {
    if (versions > 1) this.dirty.add(key);
  }

  current(read: (kind: RecordKind, id: string) => RecState): RecState[] {
    for (const key of this.dirty) {
      const slash = key.indexOf('/');
      const state = read(key.slice(0, slash) as RecordKind, key.slice(slash + 1));
      if (state.heads.length > 1) this.clashes.set(key, state);
      else this.clashes.delete(key);
    }
    this.dirty.clear();
    return [...this.clashes].sort(([left], [right]) => this.ordered.get(left)! - this.ordered.get(right)!)
      .map(([, state]) => state);
  }
}
