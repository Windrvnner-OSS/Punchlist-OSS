/** Varied financial, legal and operational questions for large Q&A logs. */
const documents = [
  'audited financial statements', 'management accounts', 'covenant compliance certificate', 'customer contract list',
  'aged receivables report', 'capital expenditure budget', 'insurance schedule', 'litigation summary',
  'tax computation', 'employee census', 'lease register', 'intercompany loan agreement', 'IT security assessment',
  'environmental permit', 'pension valuation', 'board minutes', 'supplier rebate schedule', 'inventory count report',
  'bank reconciliation', 'hedging policy',
];
const requests = [
  'Can you provide the', 'What is the status of the', 'Can you explain the changes covered by the',
  'Can you reconcile the figures supporting the', 'Who prepared and reviewed the',
  'Were any exceptions noted in the',
];
const units = [
  'the UK holding company', 'the German subsidiary', 'the US operating group', 'the Nordic distribution arm',
  'the shared service center',
];
const periods = ['FY2023', 'FY2024', 'Q1 2025', 'the twelve months to June 2025', 'the second half of 2025'];
const senders = [
  'Northfield Bank', 'Harbor Credit Partners', 'Elm Street Capital', 'Calder & Wren LLP', '', 'Orchard Lane Advisers',
];

/** The zero-based index selects one of 3,000 distinct combinations of request, document, unit and period. */
export function scaleQuestionText(index: number): string {
  const period = periods[index % periods.length];
  const unitIndex = Math.floor(index / periods.length);
  const unit = units[unitIndex % units.length];
  const documentIndex = Math.floor(unitIndex / units.length);
  const document = documents[documentIndex % documents.length];
  const request = requests[Math.floor(documentIndex / documents.length)];
  return `${request} ${document} for ${unit} in ${period}?`;
}

export const scaleQuestionSender = (index: number) => senders[index % senders.length];
