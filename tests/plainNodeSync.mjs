import { spawnSync } from 'node:child_process';

const guard = process[Symbol.for('punchlist.testChildOwnership.facade')];
let pending;
guard?.registerOwner((request) => {
  if (request.operation !== 'spawnSync' || request.token !== pending || !pending) return undefined;
  const token = pending;
  pending = undefined;
  return { token };
}, () => { throw new Error('The plain Node specs only own synchronous launches'); });

export function runSync(file, args, options) {
  const bounded = { ...options, killSignal: 'SIGKILL' };
  if (!guard) return spawnSync(file, args, bounded);
  const token = {};
  pending = token;
  try {
    return guard.syncOwned(file, args, bounded, token, (argv, prepared) => spawnSync(file, argv, prepared));
  } finally {
    pending = undefined;
  }
}
