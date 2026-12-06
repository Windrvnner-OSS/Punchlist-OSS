import type { Deal } from '../../domain/model';

type ContextFields = Partial<Pick<Deal, 'counterparty' | 'target' | 'memory'>>;

/** Edit party context in the same deal write and keep the exact previous values for Undo (#1739). */
export function editDealContext(input: ContextFields, next: Deal, before: ContextFields, said: string[]) {
  const { counterparty, target, memory } = input;
  if (counterparty !== undefined && counterparty !== next.counterparty) {
    before.counterparty = next.counterparty;
    next.counterparty = counterparty;
    said.push(counterparty ? `Counterparty set to ${counterparty}` : 'Counterparty cleared');
  }
  if (target !== undefined && target !== next.target) {
    before.target = next.target;
    next.target = target;
    said.push(target ? `Target set to ${target}` : 'Target cleared');
  }
  if (memory !== undefined && JSON.stringify(memory) !== JSON.stringify(next.memory)) {
    before.memory = next.memory;
    next.memory = memory;
    said.push('Deal memory updated');
  }
}
