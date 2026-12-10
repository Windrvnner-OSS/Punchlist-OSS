import { vi } from 'vitest';
import type { nodeFolder } from '../../src/backend/nodeFolder';

type Folder = Pick<ReturnType<typeof nodeFolder>, 'readPublishedBytes' | 'publishExclusiveBytes'>;

export function pendingReadback(shared: Folder, match: string, prefix = 'check.') {
  const publish = shared.publishExclusiveBytes.bind(shared);
  const read = shared.readPublishedBytes.bind(shared);
  let waiting = true;
  const names: string[] = [];
  const targets = new Set<string>();
  vi.spyOn(shared, 'publishExclusiveBytes').mockImplementation((name, bytes) => {
    publish(name, bytes);
    if (waiting && name.startsWith(prefix) && Buffer.from(bytes).includes(Buffer.from(match))) {
      targets.add(name);
      names.push(name);
    }
  });
  vi.spyOn(shared, 'readPublishedBytes').mockImplementation((name) =>
    waiting && targets.has(name) ? null : read(name));
  return { names, reveal: () => { waiting = false; } };
}
