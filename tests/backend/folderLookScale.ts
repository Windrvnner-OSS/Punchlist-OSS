/** Twenty facilities, five report types, and five years of quarterly reports. */
export function putQuarterlyReports(room: string, put: (root: string, rel: string, text: string) => void) {
  const reports = [
    'Capital Expenditure', 'Liquidity Forecast', 'Maintenance Reserve', 'Insurance Claims', 'Debt Service',
  ];
  for (let year = 2022; year <= 2026; year++) {
    for (let quarter = 1; quarter <= 4; quarter++) {
      for (let facility = 1; facility <= 20; facility++) {
        const period = `Q${quarter} ${year}`;
        for (const report of reports) {
          const rel = `Finance/Facility ${facility}/${report} - ${period}.csv`;
          const row = `${report},Facility ${facility},${period},${facility * 12000}\n`;
          put(room, rel, `Report,Facility,Period,Amount\n${row}`);
        }
      }
    }
  }
}
