/** The demo findings written on its first pass. */
export const mockFindingSeeds = [
  {
    title: 'Technical report and information memorandum disagree on the operating assumption',
    workstream: 'Technical',
    body: ['The technical advisor supports a lower figure than the one the information memorandum relies on. [^1] '
      + 'The base case uses the higher figure throughout. [^2]'],
    sources: [
      { doc: 'Technical advisor report.pdf', loc: 'p. 41' },
      { doc: 'Information memorandum.pdf', loc: 'p. 22' },
    ],
  },
  {
    title: 'Lock-up ratio in the credit agreement draft differs from the term sheet', workstream: 'Legal',
    body: ['The draft sets the distribution lock-up at 1.25x. [^1] The signed term sheet has 1.30x. [^2]'],
    sources: [
      { doc: 'Credit agreement (draft 1).pdf', loc: 'p. 142' },
      { doc: 'Term sheet (signed).pdf', loc: 'p. 6' },
    ],
  },
  {
    title: 'Revenue contract covers less capacity than the base case assumes', workstream: 'Commercial',
    body: ['The executed contract covers part of the capacity only. [^1] '
      + 'The model treats all of it as contracted. [^2]'],
    sources: [{ doc: 'Capacity agreement.pdf', loc: 'p. 88' }, { doc: 'Financial model.xlsx', loc: 'Revenue!D14' }],
  },
];
