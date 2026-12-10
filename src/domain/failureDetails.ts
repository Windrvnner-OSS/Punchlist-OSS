import type { MeaningIndexStatus } from './meaningSearch';
import type { Failure, StaleValues, VersionConflict } from './result';

/** Known diagnostic data that may cross a failure boundary. Raw model replies are log-only. */
export interface FailureContext {
  recordId?: string;
  dealId?: string;
  copyRecordId?: string;
  copyDealId?: string;
  findingId?: string;
  requestId?: string;
  refusalReason?: string;
  stopCut?: true;
}

interface FailureDetails extends FailureContext {
  fields?: Record<string, string>;
  current?: unknown;
  expected?: number;
  actual?: number;
  stale?: StaleValues;
  versionConflict?: VersionConflict;
  matches?: { id: string; name: string }[];
  versions?: true;
  meaningIndex?: MeaningIndexStatus;
}

const detailKeys = {
  recordId: true, dealId: true, copyRecordId: true, copyDealId: true, findingId: true, requestId: true,
  refusalReason: true, stopCut: true, fields: true, expected: true, actual: true, stale: true, current: true,
  versionConflict: true, matches: true, versions: true, meaningIndex: true,
} satisfies Record<keyof FailureDetails, true>;

export function failureDetails(error: unknown): FailureDetails {
  const source = (error ?? {}) as FailureDetails;
  return Object.fromEntries(
    Object.keys(detailKeys).flatMap((key) => {
      const field = key as keyof FailureDetails;
      const value = source[field];
      return value === undefined ? [] : [[field, value]];
    }),
  );
}

export function failureClassification(error: unknown) {
  const source = (error ?? {}) as {
    kind?: Failure['kind'];
    reason?: Exclude<Failure, { kind: 'storageFull' }>['reason'];
  };
  const { kind, reason } = source;
  return {
    ...(kind === undefined ? {} : { kind }),
    ...(reason !== undefined && (kind !== undefined || reason === 'quota' || reason === 'stopped') ? { reason } : {}),
  };
}
