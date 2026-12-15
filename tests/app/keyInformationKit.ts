import { ok } from '../../src/domain/result';
import { EditDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { emptyDeal, make } from './dealKit';

export const sources = [{ doc: 'Agreement.pdf', docId: 'doc_agreement', loc: 'p. 12', quoteConfirmed: true as const }];
export const docs = { list: async () => ok([{ name: sources[0].doc, docId: sources[0].docId, folder: '' }]) };
export const financing = { action: 'add' as const, heading: 'Financing', text: 'A credit facility.\n' };

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

export async function fixture(keyInformation: (input: never) => Promise<unknown>) {
  const made = make({ ai: { keyInformation }, docs });
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  const lookup = () => session.dispatch({ name: 'LookUpKeyInformation', input: { dealId } });
  const edit = (input: Record<string, unknown>) => made.store.dispatch(EditDeal, { dealId, ...input });
  const deal = () => made.store.get().deals[dealId];
  const applied = () => Object.values(made.store.get().ops).find(
    (op) => op.command === 'ApplyKeyInformation' && op.inverse,
  );
  return { ...made, dealId, session, lookup, edit, deal, applied };
}

