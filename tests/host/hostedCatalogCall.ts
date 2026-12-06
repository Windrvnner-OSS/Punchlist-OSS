import { createCatalogSession, type CatalogRequest } from '../../src/app/dispatchCatalog';
import type { ConfirmationAnswer } from '../../src/app/actionConfirmation';
import type { Store } from '../../src/app/store';

export async function callHosted(store: Store, request: CatalogRequest, ...answers: ConfirmationAnswer[]) {
  const session = createCatalogSession(store);
  try {
    let result = await session.dispatch(request);
    for (const answer of answers) {
      if (!result.ok || result.value.kind !== 'confirmation') break;
      result = await session.confirm(result.value.receipt, answer);
    }
    return result;
  } finally {
    session.dispose();
  }
}
