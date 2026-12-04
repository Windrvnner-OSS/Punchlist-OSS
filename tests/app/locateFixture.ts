import { CreateDeal } from '../../src/app/commands/deals';
import { openLocate } from '../../src/app/relink';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

const folder = { path: 'D:/VDR', label: 'VDR', files: 1, size: '0.1 GB' };

export async function locating() {
  const made = make({ fs: { pickFolders: async () => ok(['E:/Moved']) } });
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Locate recovery', folders: [folder] });
  const dealId = Object.keys(made.store.get().deals)[0];
  const place = { dealId, folder: folder.path, local: 'E:/VDR' };
  openLocate(made.store);
  return { ...made, place };
}
