// A Vitest process started by a test must not inherit the outer run's VITEST_* settings, such as the CI
// worker cap (#95), which would override the nested run's own flags.
export function withoutVitestEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('VITEST')));
}
