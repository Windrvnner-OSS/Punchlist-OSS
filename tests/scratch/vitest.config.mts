import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { silent: false, include: ['tests/scratch/timing-scale.test.ts'], env: { PUNCHLIST_AI_KEY: '' } },
});
