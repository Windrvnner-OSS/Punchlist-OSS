import { sha256 } from '../../../src/domain/sha256';
import { docIdFor } from '../../../src/domain/documentId';
import { pdf } from '../../e2e/kit';

export const FIRST_REVISION = 'Credit Agreement 2026-03-01.pdf';
export const SECOND_REVISION = 'Credit Agreement 2026-04-01.pdf';
export const READ_REVISIONS = 'Read both credit agreement revisions.';

const terms = 'Credit agreement repayments of principal and interest fall due after project completion in';
export const FIRST_REVISION_BYTES = pdf(terms + ' March', 2);
export const SECOND_REVISION_BYTES = pdf(terms + ' April', 2);
export const FIRST_REVISION_ID = docIdFor(sha256(FIRST_REVISION_BYTES));
export const SECOND_REVISION_ID = docIdFor(sha256(SECOND_REVISION_BYTES));
