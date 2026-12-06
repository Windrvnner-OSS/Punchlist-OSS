import { callHosted } from '../host/hostedCatalogCall';
import type { Store } from '../../src/app/store';
import type { Result } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import type { Transaction } from '../../src/ports';
import type { withCatalogHost } from '../host/dispatchCatalogFixture';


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
  callHosted(store, { name, input, submissionId });
