export function displayedPathFixtures(city: string): string[] {
  const folders = ['Financing', 'Tax', 'Leases', 'Insurance', 'Disclosure'];
  const records = ['Side Letter', 'Schedule', 'Certificate', 'Board Minutes', 'Amendment'];
  return folders.flatMap((folder) => records.flatMap((record) =>
    Array.from({ length: 12 }, (_, index) => `${folder}/${city}  ${record} (rev ${index + 1}).pdf`)));
}
