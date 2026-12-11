// @vitest-environment node
import { fenced } from './fence';
import { doc } from './reviewKit';

export const CREDIT = doc(1, 'Credit Agreement.docx', { summary: 'Credit margin and maturity.', keywords: ['margin'] });
export const exhibits = Array.from({ length: 199 }, (_, index) => doc(index + 2, `Data Room Exhibit ${index + 1}.pdf`));
export const documents = [CREDIT, ...exhibits];
export const room = { d1: documents };
export const exact = 'Interest accrues at three percent.';
export const invented = 'Interest accrues at five percent.';
export const uncited = 'The rate changes on completion.';
export const missing = 'The consent date is unavailable. [^absent]';
export const source = (quote: string) => ({ doc: CREDIT.docId, page: 1, quote });
export const bad = `${uncited} ${invented} [^1] ${missing}`;
export const good = `${exact} [^1] ${missing}`;
export const firstSentence = new RegExp(`Sentence 1 \\(\\n${fenced(uncited).source}`);

export const pageText = async () => exact;
