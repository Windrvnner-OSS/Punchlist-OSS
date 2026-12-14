// @vitest-environment node
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { handledFiles } from '../../src/domain/model';
import { indexAll, pc, pdf, put, tmp } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

// a one-page PDF encrypted with a password required to open it (RC4-128, made with a standard PDF library)
const PROTECTED = Buffer.from([
  'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDMxYjJmMWVlNmE+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBl',
  'IC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2Vz',
  'IDIgMCBSCi9PdXRsaW5lcyA3IDAgUgo+PgplbmRvYmoKNCAwIG9iago8PAovVHlwZSAvUGFnZQovTWVkaWFCb3ggWyAwIDAgNjEy',
  'IDc5MiBdCi9Db250ZW50cyA1IDAgUgovUmVzb3VyY2VzIDw8Ci9Gb250IDw8Ci9GMSA2IDAgUgo+Pgo+PgovUGFyZW50IDIgMCBS',
  'Cj4+CmVuZG9iago1IDAgb2JqCjw8Ci9MZW5ndGggNzEKPj4Kc3RyZWFtCvF8whkC24eTDVpleXw5HvqJFMMhWh/JtVsTwwJdVp5v',
  '0igpCM3Ge/LvM/1RM6SMBBFkhskpnPk0u5uUzOZEA51tcz5zTqIHCmVuZHN0cmVhbQplbmRvYmoKNiAwIG9iago8PAovVHlwZSAv',
  'Rm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjcgMCBvYmoKPDwKPj4KZW5kb2JqCjgg',
  'MCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDBlNTIyOTI1',
  'YTNlNGU4NzRjM2NmYWNiZWY1MTFhNzNhYzRlYzJiZDg2NWRjZDNkNDYyNzYxNDkxN2FiZmQ3ZTQ+Ci9VIDw3MWJjODViNWU4MDcw',
  'ZjE3ZjlmNTAyZmFhYjg4YjU1NzI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDkKMDAw',
  'MDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNTkgMDAwMDAgbiAKMDAwMDAwMDExOCAwMDAwMCBu',
  'IAowMDAwMDAwMTgzIDAwMDAwIG4gCjAwMDAwMDAzMTEgMDAwMDAgbiAKMDAwMDAwMDQzMiAwMDAwMCBuIAowMDAwMDAwNTAyIDAw',
  'MDAwIG4gCjAwMDAwMDA1MjMgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA5Ci9Sb290IDMgMCBSCi9JbmZvIDEgMCBSCi9JRCBb',
  'IDw2NjMxMzkzOTY1MzkzNTMwMzQ2NTM2MzQzODM4NjM2MTMwMzIzODYyMzQzMDMwMzIzOTMzMzk2NjY0NjUzNjMwPiA8NjYzMTM5',
  'Mzk2NTM5MzUzMDM0NjUzNjM0MzgzODYzNjEzMDMyMzg2MjM0MzAzMDMyMzkzMzM5NjY2NDY1MzYzMD4gXQovRW5jcnlwdCA4IDAg',
  'Ugo+PgpzdGFydHhyZWYKNzM4CiUlRU9GCg==',
].join(''), 'base64');

describe('#428 a folder of password-protected PDFs is not reported as indexed', () => {
  it('three protected PDFs: the progress count of indexed files is the files really indexed (0)', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    // the stand-in converter refuses a file called "Locked", as LibreOffice refuses a password-protected one
    for (const n of [1, 2, 3]) put(vdr, `Locked memo ${n}.pdf`, Buffer.concat([PROTECTED, Buffer.from(`\n% ${n}`)]));
    const a = pc(root, 'office', undefined, { index: true });
    const progress = await indexAll(a, vdr);
    // intermediate value: no document entry was made for any of them, and the job log says why
    expect(a.docs.records('d1').filter((r) => r.pages !== undefined)).toHaveLength(0);
    expect(progress.log.join(' ')).toMatch(/Indexed 0 files.*could not be/);
    const shown = progress.folders.find((f) => f.path === vdr)!;
    expect(shown.files).toBe(3);
    // the count Overview shows as "indexed" must not claim the three files that could not be read
    expect(shown.indexed).toBe(0);
    // they are tried and unread, so the folder is through with them and a resume does not start it again
    expect(shown.unread).toBe(3);
    expect(handledFiles(shown)).toBe(shown.files);
  });

  it('control: three readable PDFs are all indexed', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    for (const n of [1, 2, 3]) put(vdr, `Memo ${n}.pdf`, pdf(`memo ${n}`));
    const a = pc(root, 'office', undefined, { index: true });
    const progress = await indexAll(a, vdr);
    const shown = progress.folders.find((f) => f.path === vdr)!;
    expect(shown.files).toBe(3);
    expect(a.docs.records('d1').filter((r) => r.pages !== undefined)).toHaveLength(3);
    expect(shown.indexed).toBe(3);
  });
});
