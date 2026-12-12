import { dealList } from '../backend/dealList';

const workstreams = [
  ['Legal', 'Counsel provided the signed copy', 'Execution set.pdf'],
  ['Financial', 'The supporting schedule is in the latest lender model', 'Lender model.xlsx'],
  ['Insurance', 'The broker confirmed coverage', 'Bound coverage report.pdf'],
  ['Technical', 'The independent engineer confirmed this', 'Engineering diligence report.pdf'],
  ['Tax', 'The assumptions and qualifications are set out in the memo', 'Tax memorandum.pdf'],
  ['Commercial', 'The transaction documents include the closing schedule', 'Closing checklist.pdf'],
];

export function dealQuestionRows(count: number) {
  return [...new Set(dealList().items)].slice(0, count).map((subject, index) => {
    const [workstream, evidence, doc] = workstreams[index % workstreams.length];
    return {
      number: index + 1,
      text: `${subject}.`,
      response: `${evidence}. Confirmed: ${subject}.`,
      workstream,
      source: { doc, docId: `fixture-${workstream.toLowerCase()}`, loc: `section ${index % 12 + 1}` },
    };
  });
}
