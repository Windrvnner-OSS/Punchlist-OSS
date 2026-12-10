// @vitest-environment node
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { AddDealItems, BringInList, offeredItems } from '../../src/app/commands/checklist';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { Undo } from '../../src/app/commands/undo';
import { bringIn } from '../../src/app/checklistImport';
import { undoChecklistImport } from '../../src/app/checklistImportUndo';
import { conflictLabel } from '../../src/app/recordLabel';
import { firmOf, listId, type Layer } from '../../src/domain/checklist';
import { PC, pc, list, deal, syncAll, itemsOf } from './checklistItemsKit';

describe('each list of the firm’s is a record of its own', () => {
  const big = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} item ${i + 1}`);
  const lists = (p: PC) => firmOf(p.store.get().firmList).lists.map((l) => [l.layer, l.name, l.items.length]);

  describe('two different lists brought in on two PCs at once', { concurrent: false, shuffle: false }, () => {
    const office = pc('PC A', 'adoe');
    const home = pc('PC B', 'sroe');
    let solar: string;
    let storage: string;
    afterAll(() => {
      office.store.dispose();
      home.store.dispose();
    });

    it('shares the 2,000 General items on the two deals', async () => {
      await office.store.boot();
      await bringIn(office.store, list('broad', '', big('General', 2000)));
      solar = await deal(office, 'Proseware', {});
      await office.store.dispatch(EditDeal, { dealId: solar, sector: 'Solar' });
      storage = await deal(office, 'Wingtip', {});
      await office.store.dispatch(EditDeal, { dealId: storage, sector: 'Storage' });
      await syncAll(office, home);
      await home.store.boot();
      for (const id of [solar, storage]) await home.store.loadDeal(id, { gaps: false });
    });

    it('keeps both independently imported sector lists without a conflict', async () => {
      expect((await bringIn(office.store, list('sector', 'Solar', big('Solar', 400)))).ok).toBe(true);
      expect((await bringIn(home.store, list('sector', 'Storage', big('Storage', 400)))).ok).toBe(true);
      await syncAll(office, home);
      for (const peer of [office, home]) {
        expect(Object.keys(peer.store.get().conflicts)).toEqual([]);
        expect(lists(peer)).toEqual([['broad', '', 2000], ['sector', 'Solar', 400], ['sector', 'Storage', 400]]);
      }
    });

    for (const peer of [office, home]) {
      it(`loads 2,400 active items on each matching deal at ${peer.label}`, async () => {
        for (const id of [solar, storage]) {
          await peer.store.retryDeal(id);
          expect(itemsOf(peer, id).filter((item) => !item.off)).toHaveLength(2400);
        }
      });
    }

    it('starts a new deal with General and its matching sector items', async () => {
      const fresh = await deal(home, 'Trey', {});
      await home.store.dispatch(EditDeal, { dealId: fresh, sector: 'Storage' });
      expect(itemsOf(home, fresh)).toHaveLength(2400);
    });
  });

  it('the same items brought in from two files on two PCs at once are one version', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await syncAll(A, B); await B.store.boot();
    await bringIn(A.store, { ...list('sector', 'Storage', big('Storage', 50)), file: 'Storage.xlsx' });
    await bringIn(B.store, { ...list('sector', 'storage', big('Storage', 50)), file: 'Storage (1).xlsx' });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(Object.keys(p.store.get().conflicts)).toEqual([]);
    expect(lists(p).length).toBe(1); }
  });

  it('bringing in a list that is in two versions is refused, even with the items of the version shown', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await syncAll(A, B); await B.store.boot();
    await bringIn(A.store, list('sector', 'Storage', ['Fire protection plan']));
    await bringIn(B.store, list('sector', 'Storage', ['Augmentation plan']));
    await syncAll(A, B);
    const shown = A.store.get().firmList[listId('sector', 'Storage')];
    const r = await bringIn(A.store, list('sector', 'Storage', shown.items.map((i) => i.text)));
    expect(!r.ok && r.error.message).toMatch(/two versions\. Choose one first/);
  });

  it(
    'bringing in the same list from the same file writes nothing, and there is nothing of it to undo; from ' +
    'another file, the file is kept',
    async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    const rev = A.store.get().firmList[listId('broad', '')].rev;
    const r = await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    expect(r.ok && r.value.opIds).toEqual([]);
    expect(A.store.get().firmList[listId('broad', '')].rev).toBe(rev);
    const o = await bringIn(A.store, { ...list('broad', '', ['Insurance is in place']), file: 'other name.xlsx',
      fileDate: '2026-11-16' });
    expect(o.ok && o.value.opIds.length).toBe(1);
    expect(A.store.get().firmList[listId('broad', '')]).toMatchObject(
      { file: 'other name.xlsx', fileDate: '2026-11-16' });
  });

  it(
    'the same list changed on two PCs at once: only it waits for a choice; a deal made meanwhile gets the ' +
    'other lists and the items both versions hold',
    async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await syncAll(A, B); await B.store.boot();
    await bringIn(A.store, list('sector', 'Storage', ['Battery warranty', 'Fire plan', 'Augmentation plan']));
    await bringIn(B.store, list('sector', 'Storage', ['Battery warranty', 'Fire plan', 'Round-trip efficiency']));
    await syncAll(A, B);
    const sid = listId('sector', 'Storage');
    expect(Object.keys(A.store.get().conflicts)).toEqual([sid]);
    expect(conflictLabel(A.store.get(), A.store.get().conflicts[sid])).toBe('The Storage list');
    // other lists carry on: the general list can still be replaced
    expect((await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Hedging is in place']))).ok).toBe(true);
    // bringing in the split list again is refused until a person chooses
    expect((await bringIn(A.store, list('sector', 'Storage', ['Battery warranty']))).ok).toBe(false);
    const fresh = await deal(A, 'Trey', {}); await A.store.dispatch(EditDeal, { dealId: fresh, sector: 'Storage' });
    expect(itemsOf(A, fresh).map((i) => i.text)).toEqual(
      ['Battery warranty', 'Fire plan', 'Hedging is in place', 'Insurance is in place']);
    const keep = A.store.get().conflicts[sid].versions.find(
      (v) => (v.data as any).items.some((i: any) => i.text === 'Round-trip efficiency'))!;
    expect((await A.store.dispatch(ResolveConflict, { dealId: '', recordId: sid, keep: keep.id })).ok).toBe(true);
    expect(A.store.get().conflicts[sid]).toBeUndefined();
  });

  describe('2,000 structure, sector and technology names', { concurrent: false, shuffle: false }, () => {
    const office = pc('PC A', 'adoe');
    const layers: Layer[] = ['product', 'sector', 'technology'];
    // Each name shares its first 24 characters with all the others, so a cut name would collide.
    const prefix = 'Long shared list name prefix '.repeat(3);
    const names = Array.from({ length: 2000 }, (_, index) => `${prefix}${index} ${'x'.repeat(index % 400)}`);
    const perBatch = 250;
    beforeAll(async () => { await office.store.boot(); });
    afterAll(() => { office.store.dispose(); });

    for (let start = 0; start < names.length; start += perBatch) {
      it(`stores lists ${start + 1} through ${start + perBatch} without a refusal`, async () => {
        for (let index = start; index < start + perBatch; index++) {
          const name = names[index];
          const input = { list: list(layers[index % 3], name, ['Insurance is in place']) };
          const written = await office.store.dispatch(BringInList, input);
          expect(written.ok, name.slice(0, 40)).toBe(true);
        }
      });
    }

    it('keeps every name whole after all lists are stored', () => {
      const kept = firmOf(office.store.get().firmList).lists.filter((entry) => entry.layer !== 'broad');
      expect(kept.map((entry) => entry.name).sort()).toEqual([...names].sort());
    });
  });

  it('a deal takes a long structure, sector and technology name as given, on a new deal and when edited', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const long = (tag: string) => `${tag} ${'a list name of any length '.repeat(20).trim()}`;
    const kinds = { product: long('Structure'), sector: long('Sector'), technology: long('Technology') };
    const id = await deal(A, 'Longnames', kinds);
    expect(A.store.get().deals[id]).toMatchObject(kinds);
    const edited = { product: long('Structure two'), sector: long('Sector two'), technology: long('Technology two') };
    expect((await A.store.dispatch(EditDeal, { dealId: id, ...edited })).ok).toBe(true);
    expect(A.store.get().deals[id]).toMatchObject(edited);
  });

  it('a list changed on another PC offers new items only to loaded deals that are not closed', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Model is audited', 'Hedging is in place']));
    const a = await deal(A, 'Proseware');
    await syncAll(A, B); await B.store.boot();
    // B brings the list in again without Proseware loaded: the list changes, the deal does not
    expect((await B.store.dispatch(BringInList,
      { list: list('broad', '', ['insurance is in place.', 'Model is audited', 'Lenders’ counsel opinion',
      'Security is perfected']) })).ok).toBe(true);
    await syncAll(A, B);
    const offered = () => offeredItems(A.store.get(), a).map((w) => w.text);
    expect(offered()).toEqual(['Lenders’ counsel opinion', 'Security is perfected']);
    expect(offeredItems(B.store.get(), a)).toEqual([]);
    // not loaded on B: what it holds is not known there
    await A.store.dispatch(EditDeal, { dealId: a, group: 'closed' });
    expect(offered()).toEqual([]);
    await A.store.dispatch(EditDeal, { dealId: a, group: 'live' });
    const r = await A.store.dispatch(AddDealItems, { dealId: a, items: offeredItems(A.store.get(), a) });
    expect(r.ok).toBe(true);
    expect(offered()).toEqual([]);
    // Undo turns them off: they stay on the deal, so they are not offered again
    expect((await A.store.dispatch(Undo, { opId: (r as any).value.opId })).ok).toBe(true);
    expect(itemsOf(A, a).filter((i) => i.off).map((i) => i.text)).toEqual(
      ['Lenders’ counsel opinion', 'Security is perfected']);
    expect(offered()).toEqual([]);
    // the same list changed on both PCs at once: only the items both versions hold are offered
    await syncAll(A, B);
    await A.store.dispatch(BringInList,
      { list: list('broad', '', ['Insurance is in place', 'Model is audited', 'Tax opinion', 'Hedging is in place']) });
    await B.store.dispatch(BringInList,
      { list: list('broad', '', ['Insurance is in place', 'Model is audited', 'Tax opinion',
      'Hedging is in place', 'Fire plan']) });
    await syncAll(A, B);
    expect(Object.keys(A.store.get().conflicts)).toEqual([listId('broad', '')]);
    expect(offered()).toEqual(['Tax opinion']);
  });

  it(
    'a PC whose copy of a list is older than the one that added a deal’s items offers no Add them (linking ' +
    'design, section 5)',
    async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await syncAll(A, B); await B.store.boot();
    const lid = listId('broad', ''); const old = B.store.get().firmList[lid];
    // A brings in a new version, which adds its item to the deal under the list's new rev
    const a = await deal(A, 'Proseware');
    expect((await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Tax opinion']))).ok).toBe(true);
    const tax = itemsOf(A, a).find((i) => i.text === 'Tax opinion')!;
    expect(tax.from).toEqual([{ layer: 'broad', value: '', rev: A.store.get().firmList[lid].rev }]);
    // the same deal, read with that older copy of the list and a third item it does not hold: nothing is offered
    const behind = { ...A.store.get(), firmList: {
      [lid]: { ...old, items: [...old.items, { text: 'An old wording since dropped' }] } } };
    expect(old.rev).toBeLessThan(tax.from[0].rev!);
    expect(offeredItems(behind, a)).toEqual([]);
    // with the list as new as the deal's items, it is offered
    const current = { ...A.store.get(),
      firmList: { [lid]: { ...A.store.get().firmList[lid],
      items: [...A.store.get().firmList[lid].items, { text: 'Hedging is in place' }] } } };
    expect(offeredItems(current, a).map((w) => w.text)).toEqual(['Hedging is in place']);
  });

  it('Undo all of a bring-in puts the list back first, and leaves on an item another of the deal’s lists holds',
    async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const id = await deal(A, 'Proseware', {}); await A.store.dispatch(EditDeal, { dealId: id, sector: 'Solar' });
    const g = await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Taxes are paid']));
    await bringIn(A.store, list('sector', 'Solar', ['Insurance is in place', 'Module warranties']));
    expect(await undoChecklistImport(A.store, (g as any).value.opIds)).toMatchObject({ ok: true, value: { left: [] } });
    expect(A.store.get().firmList[listId('broad', '')]).toBeUndefined();
    expect(itemsOf(A, id).map((i) => [i.text, i.off])).toEqual(
      [['Insurance is in place', false], ['Module warranties', false], ['Taxes are paid', true]]);
  });

  it('Undo all does nothing when the list has changed since', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const id = await deal(A, 'Proseware');
    const g = await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Taxes are paid']));
    expect((await undoChecklistImport(A.store, (g as any).value.opIds)).ok).toBe(false);
    expect(itemsOf(A, id).map((i) => [i.text, i.off])).toEqual(
      [['Insurance is in place', false], ['Taxes are paid', false]]);
  });

  it('a swap away from a list in two versions turns off the items either version brought', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await bringIn(A.store, list('sector', 'Solar', ['Module warranty']));
    const d = await deal(A, 'Proseware'); await A.store.dispatch(EditDeal, { dealId: d, sector: 'Storage' });
    await syncAll(A, B); await B.store.boot(); await B.store.loadDeal(d, { gaps: false });
    await bringIn(A.store, list('sector', 'Storage', ['Battery warranty', 'Augmentation plan']));
    await bringIn(B.store, list('sector', 'Storage', ['Battery warranty', 'Round-trip efficiency']));
    await syncAll(A, B); await A.store.retryDeal(d);
    expect(A.store.get().conflicts[listId('sector', 'Storage')]?.versions.length).toBe(2);
    expect((await A.store.dispatch(EditDeal, { dealId: d, sector: 'Solar', swap: true })).ok).toBe(true);
    expect(itemsOf(A, d).map((i) => [i.text, i.off])).toEqual(
      [['Augmentation plan', true], ['Battery warranty', true], ['Module warranty', false],
      ['Round-trip efficiency', true]]);
  });

  it('Undo all leaves an identical concurrent list import without naming who imported it', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); await syncAll(A, B); await B.store.boot();
    const a = await bringIn(A.store, { ...list('sector', 'Storage', ['Fire protection plan']), file: 'Storage.xlsx' });
    await bringIn(B.store, { ...list('sector', 'Storage', ['Fire protection plan']), file: 'Storage (1).xlsx' });
    await syncAll(A, B);
    expect(Object.keys(A.store.get().conflicts)).toEqual([]);
    const u = await undoChecklistImport(A.store, (a as any).value.opIds);
    expect(!u.ok && u.error.message).toMatch(/^Not undone: “Import a checklist” .*imported elsewhere\.$/);
    await syncAll(A, B);
    for (const p of [A, B]) expect(lists(p)).toEqual([['sector', 'Storage', 1]]);
  });
});
