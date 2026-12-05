import fs from 'node:fs';
import path from 'node:path';

export async function checkDelayedFolderRollback(page, { root, shared }, say) {
  const candidate = path.join(root, 'Delayed rollback candidate');
  fs.mkdirSync(candidate);
  const file = 'changes-rollback-test-_-0001.jsonl';
  const poison = JSON.stringify({
    v: 1, pc: 'rollback-test', seq: 1, at: '2026-11-17T00:00:00.000Z', by: 'test',
    from: 'Other PC', recs: [], audit: [null],
  }) + '\n';
  const originalPoison = path.join(shared, file);
  fs.writeFileSync(path.join(candidate, file), poison);
  fs.writeFileSync(originalPoison, poison);
  try {
    const result = await page.evaluate((target) => window.punchlist.call('place', 'use', [target]), candidate);
    if (result.ok) throw new Error('Expected the broken replacement to be refused');
    await page.reload();
    // the reloaded window has no working backend yet: the folder it opened on is unreadable
    await page.waitForFunction(() => window.store?.get().boot.stage !== 'ready', null, { timeout: 30000 });
  } finally {
    fs.unlinkSync(originalPoison);
  }
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready', null, { timeout: 45000 });
  say('delayed-rollback-restarts-a-window-without-a-backend', true);
}
