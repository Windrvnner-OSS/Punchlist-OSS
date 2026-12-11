// The waiting flag is only observable by reading status across the CLI process boundary.
export const signInWait = { timeout: 30_000, interval: 250 };
