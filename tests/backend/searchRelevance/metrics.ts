interface Row {
  cls: string;
  rank: number | null;
}

interface ClassMetrics {
  cls: string;
  count: number;
  rankOne: number;
  firstPage: number;
  found: number;
}

export type Table = ClassMetrics[];

export function summarize(rows: Row[], firstPage: number): Table {
  const classes = new Map<string, ClassMetrics>();
  for (const { cls, rank } of rows) {
    const totals = classes.get(cls) ?? { cls, count: 0, rankOne: 0, firstPage: 0, found: 0 };
    totals.count += 1;
    if (rank === 1) totals.rankOne += 1;
    if (rank !== null && rank <= firstPage) totals.firstPage += 1;
    if (rank !== null) totals.found += 1;
    classes.set(cls, totals);
  }

  return [...classes.values()].map(({ cls, count, rankOne, firstPage, found }) => ({
    cls,
    count,
    rankOne: rankOne / count,
    firstPage: firstPage / count,
    found: found / count,
  }));
}

export function formatTable(table: Table): string {
  const percent = (share: number) => `${(share * 100).toFixed(2)}%`.padStart(10);
  const header = 'Class       Count     Rank 1 First page      Found';
  const lines = table.map(({ cls, count, rankOne, firstPage, found }) => [
    cls.padEnd(10), String(count).padStart(6), percent(rankOne), percent(firstPage), percent(found),
  ].join(' '));
  return [header, ...lines].join('\n');
}
