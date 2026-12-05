// @vitest-environment node
// A test that reads or writes a real disk takes many times longer on a busy shared runner (a real-folder test ran
// 6.9 s against vitest's 5 s default), so every test and hook gets a deadline that load cannot reach, while a hang
// still ends.
import { expect, it } from 'vitest';
import config from '../../vitest.config';

const LOAD_PROOF_MS = 30_000;

it('gives every test a default deadline that a loaded runner stays under', () => {
  expect(config.test?.testTimeout).toBeGreaterThanOrEqual(LOAD_PROOF_MS);
});

it('gives every hook the same deadline', () => {
  expect(config.test?.hookTimeout).toBeGreaterThanOrEqual(LOAD_PROOF_MS);
});
