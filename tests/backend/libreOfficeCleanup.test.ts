import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/libreOfficeConverter';
import * as profile from '../../src/backend/libreOfficeProfile';
import * as office from '../../src/backend/officeProcess';
import { errorChainText } from '../../src/domain/result';

it('keeps the failed run and its fields when cleaning up remaining processes also fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-cleanup-'));
  const runError = Object.assign(new Error('The conversion was refused'), { code: 'EIO', status: 23 });
  const cleanupError = new Error('The leftover process could not be ended', { cause: new Error('Permission denied') });
  const run = vi.spyOn(office, 'run').mockRejectedValueOnce(runError);
  const cleanup = vi.spyOn(profile, 'endLeftovers').mockRejectedValueOnce(cleanupError);
  try {
    const converter = libreOfficeConverter({ soffice: 'unused', profile: path.join(dir, 'lo') });
    const result = converter.document!('<document/>');
    await expect(result).rejects.toMatchObject({
      message: 'The leftover process could not be ended: Permission denied',
      code: 'EIO',
      status: 23,
      cause: { message: 'The conversion was refused', code: 'EIO', status: 23 },
    });
    await expect(result.catch(errorChainText)).resolves.toBe(
      'The leftover process could not be ended: Permission denied: The conversion was refused',
    );
  } finally {
    run.mockRestore();
    cleanup.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
