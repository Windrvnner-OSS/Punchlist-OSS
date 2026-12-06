import type { Envelope, RecordKind } from '../domain/model';
import type { Version } from './transactions';

export interface Loaded {
  kind: RecordKind;
  id: string;
  rev: number;
  envelope: Envelope;
  /**
   * Unchosen versions in the order every PC agrees on (oldest first), with the first in `envelope.data`.
   * A record in this state takes no write except one that `resolves` every listed version.
   */
  conflict?: Version[];
  /** Who wrote each of the versions from different PCs that say the same thing and so are shown as one. */
  alike?: { by: string; from: string; here?: true }[];
  /** The writer PC of a lone deletion note; unlike a clash, it has no version metadata in `conflict`. */
  tombstoneFrom?: string;
}
