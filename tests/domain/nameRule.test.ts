import { expect, it } from 'vitest';
import { findList, firmOf, FirmLayerList, listId } from '../../src/domain/checklist';
import { memberId, ownFilesId } from '../../src/domain/model';
import { namesMatch, samePerson } from '../../src/domain/names';

const sectorList = (name: string) =>
  FirmLayerList.parse({ layer: 'sector', name, items: [], by: '', at: '' });

const regions = [
  'Alberta', 'Bavaria', 'Brittany', 'California', 'Catalonia', 'Colorado', 'Cornwall', 'Flanders', 'Galicia',
  'Hesse', 'Lombardy', 'Maine', 'Normandy', 'Ontario', 'Oregon', 'Piedmont', 'Provence', 'Quebec', 'Saxony',
  'Scotland', 'Sicily', 'Texas', 'Tuscany', 'Wales', 'Yorkshire',
];
const listSpellings = ['Energie', 'Énergie', 'ÉNERGIE', 'energie', 'ENERGIE', 'énergie'];
const sectors = ['Solar', 'Wind', 'Hydro', 'Storage', 'Geothermal', 'Biomass', 'Transmission'];
// Each pair of families differs only in the number of spaces before the sector.
const listFamilies = sectors.flatMap((sector) => regions.flatMap((region) =>
  [' ', '  '].map((space) => listSpellings.map((name) => `${name}${space}${sector} ${region}`)),
));

const givenNames = [
  ['Agnes', 'Agnès'], ['Anais', 'Anaïs'], ['Andre', 'André'], ['Chloe', 'Chloé'], ['Emile', 'Émile'],
  ['Helene', 'Hélène'], ['Ines', 'Inès'], ['Jose', 'José'], ['Leon', 'Léon'], ['Lucia', 'Lucía'],
  ['Noemie', 'Noémie'], ['Rene', 'René'], ['Sofia', 'Sofía'], ['Zoe', 'Zoé'],
];
const surnames = [
  'Alvarez', 'Bernard', 'Berger', 'Costa', 'Dubois', 'Durand', 'Fischer', 'Fontaine', 'Garcia', 'Gomes',
  'Laurent', 'Legrand', 'Lopez', 'Martin', 'Mercier', 'Moreau', 'Morin', 'Novak', 'Petit', 'Reyes', 'Rossi',
  'Silva', 'Simon', 'Thomas', 'Weber',
];
const people = givenNames.flatMap(([plain, accented]) => surnames.flatMap((surname) =>
  [plain, accented, plain.toUpperCase(), accented.toUpperCase(), plain.toLowerCase(), accented.toLowerCase()]
    .map((name) => `${name} ${surname}`),
));

it('looks up a firm list by name and gives its spelling variants one ID', () => {
  const list = sectorList('CAFE');
  expect(findList({ lists: [list] }, 'sector', 'Café')).toBe(list);
  expect(listId('sector', 'Cafe')).toBe(listId('sector', 'Café'));
  expect(findList({ lists: [{ ...list, name: 'Cafe Bar' }] }, 'sector', 'Cafe  Bar')).toBeUndefined();
});

it('finds the expected list for every spelling in 350 families', () => {
  const lists = listFamilies.map(([name]) => sectorList(name));
  for (const [index, family] of listFamilies.entries()) {
    const expected = lists[index];
    const mismatch = family.find((name) => findList({ lists }, 'sector', name) !== expected);
    expect(mismatch, `Lookup for the family of "${expected.name}"`).toBeUndefined();
  }
});

it('shares list IDs within each spelling family and keeps families distinct', () => {
  const familyIds = listFamilies.map((family) => {
    const ids = new Set(family.map((name) => listId('sector', name)));
    expect(ids.size, `IDs for the family of "${family[0]}"`).toBe(1);
    return listId('sector', family[0]);
  });
  expect(new Set(familyIds).size).toBe(listFamilies.length);
});

it('orders the same firm lists identically after shuffling the records', () => {
  const records = listFamilies.map(([name]) => ({
    ...sectorList(name), id: listId('sector', name), rev: 1, createdAt: '', updatedAt: '',
  }));
  // Put the double-space records first to reverse the input order of every pair.
  const shuffled = records.filter((_, index) => index % 2 === 1)
    .concat(records.filter((_, index) => index % 2 === 0));
  expect(firmOf(shuffled).lists.map(({ name }) => name)).toEqual(firmOf(records).lists.map(({ name }) => name));
});

const personBatches = Array.from({ length: 7 }, (_, index) => (index + 1) * 300);

it.each(personBatches)('agrees on identity for Latin person names through %i against every earlier name', (end) => {
  const ids = people.map((name) => memberId('deal', name));
  for (let index = end - 300; index < end; index++) {
    const name = people[index];
    const mismatch = people.findIndex((other, earlier) => {
      if (earlier > index) return false;
      const match = namesMatch(name, other);
      return (ids[index] === ids[earlier]) !== match || samePerson(name, other) !== match;
    });
    expect(mismatch, `Identity disagreement for "${name}" and "${people[mismatch]}"`).toBe(-1);
  }
});

it('shares Home file IDs across spellings of the same name', () => {
  expect(ownFilesId('Jose')).toBe(ownFilesId('José'));
  expect(ownFilesId('Ann')).toBe(ownFilesId('ANN'));
  expect(ownFilesId('Jose')).not.toBe(ownFilesId('Ann'));
});
