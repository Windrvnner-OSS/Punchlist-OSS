import { test, describe, beforeAll, afterAll, beforeEach, afterEach, test as aliased } from 'vitest';
import { importedOpts, helperReg } from './opts';

const { test: destructured } = { test };
const runner = { verify: test };
const key = 'timeout';
const constant = { timeout: 23_000 } as const;
aliased('alias', () => {}, 11_000);
destructured('destructured', { timeout: 12_000 }, () => {});
test('imported options', importedOpts, () => {});
runner.verify('object alias', () => {}, 13_000);
test('computed key', { [key]: 14_000 }, () => {});
test.each([1, 2])('array each %i', () => {}, 15_000);
test.each`a
${1}
${2}`('tagged each $a', () => {}, 16_000);
test('as const', constant, () => {});
helperReg('helper');
describe('outer', { timeout: 17_000 }, () => {
  describe('inner', () => {
    test('nested inherited', () => {});
    test('restored', { timeout: 4999 }, () => {});
  });
});
const extended = test.extend<{ x: number }>({ x: async ({}, use) => { await use(1); } });
extended('extended', { timeout: 18_000 }, ({ x }) => { void x; });
test.concurrent('concurrent', () => {}, 19_000);
test.skip('skipped', () => {}, 24_000);
test.fails('fails padded', () => { throw new Error('x'); }, 25_000);
beforeAll(() => {}, 31_000);
afterAll(() => {}, 32_000);
beforeEach(() => {}, 33_000);
afterEach(() => {}, 34_000);
const after = afterEach;
after(() => {}, 35_000);
describe('suite hooks', () => {
  afterEach(() => {}, 36_000);
  beforeAll(() => {}, 37_000);
  beforeEach(() => {}, 38_000);
});
test('default', () => {});
test('short override', () => {}, 1000);
test('disabled override', () => {}, 0);
beforeAll(() => { console.log('REJECTED HOOK RAN'); });
test('body sentinel', () => { console.log('REJECTED BODY RAN'); });
