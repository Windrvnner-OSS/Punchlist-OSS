// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { Subscribers } from '../../src/app/storeSeams';

describe('Subscribers', () => {
  it('tells every subscriber what is announced, until it stops listening', () => {
    const told: string[] = [];
    const subscribers = new Subscribers<[string]>();
    const stop = subscribers.subscribe((text) => told.push(`a ${text}`));
    subscribers.subscribe((text) => told.push(`b ${text}`));
    subscribers.notify('one');
    stop();
    subscribers.notify('two');
    expect(told).toEqual(['a one', 'b one', 'b two']);
  });
});
