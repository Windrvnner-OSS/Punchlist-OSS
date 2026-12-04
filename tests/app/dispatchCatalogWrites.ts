import { dispatchCatalog } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import type { Result } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import type { Transaction } from '../../src/ports';
import type { withCatalogHost } from '../desktop/dispatchCatalogFixture';

const desktop = { kind: 'desktop' } as const;

export function transactions(intercept?: (input: Transaction) => Promise<Result<never> | void>) {
  const entries: Transaction[] = [];
  const services: Parameters<typeof withCatalogHost>[2] = (backend) => {
    const services = hostServices(backend);
    const write = services.repo.transaction.bind(services.repo);
    services.repo.transaction = async (input) => {
      entries.push(input);
      return (await intercept?.(input)) ?? write(input);
    };
    return services;
  };
  return { entries, services };
}

export const call = (store: Store, name: string, input: unknown, submissionId?: string) =>
  dispatchCatalog(store, { name, input, submissionId }, desktop);
