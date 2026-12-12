// #2098 Banded MinHash, the way datasketch's MinHashLSH picks candidates: two documents become a candidate pair when
// any band of their signatures matches, so work grows with the documents rather than with every pair sharing a word.
// Bands and rows are the values datasketch's _optimal_param (lsh.py) gives for a Jaccard threshold of 0.5, 128
// permutations and equal false positive and false negative weights. Task 8 measures the threshold on room evidence.
const SIGNATURE_SLOTS = 128;
const BANDS = 25;
const ROWS = 5;

// Fixed odd multipliers give each slot its own permutation of a word's hash.
const SEEDS = (() => {
  const seeds: number[] = [];
  let state = 0x9e3779b9;
  for (let slot = 0; slot < SIGNATURE_SLOTS; slot++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    seeds.push(state);
  }
  return seeds;
})();

function wordHash(word: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < word.length; index++) hash = Math.imul(hash ^ word.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}

function mixed(hash: number, seed: number): number {
  let mix = hash ^ seed;
  mix = Math.imul(mix ^ (mix >>> 16), 0x85ebca6b);
  mix = Math.imul(mix ^ (mix >>> 13), 0xc2b2ae35);
  return (mix ^ (mix >>> 16)) >>> 0;
}

/** One key per band, equal for two word sets exactly when the band's minimum hashes all match. */
export function bandKeys(words: ReadonlySet<string>, signature: string): string[] {
  if (!words.size) return [];
  const hashes = [...words].map(wordHash);
  const minimums = SEEDS.map((seed) => Math.min(...hashes.map((hash) => mixed(hash, seed))));
  return Array.from({ length: BANDS }, (_, band) =>
    `${signature}:${band}:${minimums.slice(band * ROWS, (band + 1) * ROWS).join(',')}`);
}
