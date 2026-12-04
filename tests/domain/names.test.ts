import { expect, it } from 'vitest';
import { matchKey, sameName } from '../../src/domain/names';

it('matches capitals, accents and letter folds while keeping inner spaces and punctuation', () => {
  expect(matchKey('  ＭÜLLER  ')).toBe('muller');
  expect(sameName('Straße Ø Ł Æ Œ Đ Ð', 'STRASSE O L AE OE D D')).toBe(true);
  expect(sameName('Lender  A', 'Lender A')).toBe(false);
  expect(sameName('Acme.', 'Acme')).toBe(false);
});

it('checks deterministic keys against the control collator across scripts', () => {
  const collator = new Intl.Collator('en-US', { sensitivity: 'base' });
  const same = (a: string, b: string) => collator.compare(a.normalize('NFKC'), b.normalize('NFKC')) === 0;
  const variants = ['Müller', 'Muller', 'MÜLLER', 'Straße', 'STRASSE', 'Søren', 'Soren', 'Łukasz', 'Lukasz',
    'Ægir', 'Aegir', 'Œil', 'Oeil', 'Đan', 'Dan', 'Ðan', 'Þór', 'Thor', 'Oﬃce', 'Office',
    'İpek', 'Ipek', 'ıpek', 'ΑΘΉΝΑ', 'αθηνα', 'Νίκος', 'ΝΙΚΟΣ', 'νικοσ',
    'Ёлка', 'Елка', 'Иван', 'иван', '東京', '京東', '王', '李', 'कला', 'किला',
    'O’Neil', "O'Neil", 'Ħamrun', 'Hamrun', 'Acme\u00ad', 'Acme', 'שָׁלוֹם', 'שלום', 'مُحَمَّد', 'محمد',
    'Lender  A', 'Lender A', 'Acme.', 'Acme'];
  const corpus = [...variants, ...Array.from({ length: 13 }, (_, index) =>
    variants.map((name) => `${name} ${index}`)).flat()];
  expect(corpus.length).toBeGreaterThan(500);

  const disagreements = new Set<string>();
  for (const [index, a] of corpus.entries()) {
    for (const b of corpus.slice(index + 1)) {
      if ((matchKey(a) === matchKey(b)) !== same(a, b)) {
        const direction = same(a, b) ? 'collator only' : 'key only';
        disagreements.add(`${a.replace(/ \d+$/u, '')} / ${b.replace(/ \d+$/u, '')}: ${direction}`);
      }
    }
  }
  expect([...disagreements]).toEqual([]);
});
