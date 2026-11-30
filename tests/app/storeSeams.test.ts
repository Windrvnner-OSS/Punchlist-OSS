// @vitest-environment node
// The pieces the Store hands the window's events and frame to (#1240).
import { describe, it, expect } from 'vitest';
import { PeerRender, Subscribers } from '../../src/app/storeSeams';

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

describe('PeerRender', () => {
  const stand = () => {
    const waiting: Array<() => void> = [];
    const cancelled: number[] = [];
    const schedule = (fn: () => void) => {
      waiting.push(fn);
      const index = waiting.length - 1;
      return () => cancelled.push(index);
    };
    return { waiting, cancelled, render: new PeerRender(schedule) };
  };

  it('schedules one render for any number of requests, and is pending until it runs', () => {
    const { waiting, render } = stand();
    let ran = 0;
    render.defer(() => { ran++; });
    render.defer(() => { ran++; });
    expect(render.pending).toBe(true);
    expect(waiting).toHaveLength(1);
    waiting[0]();
    expect(ran).toBe(1);
    expect(render.pending).toBe(false);
  });

  it('cancels what is scheduled, and does nothing when nothing is', () => {
    const { cancelled, render } = stand();
    render.cancel();
    render.defer(() => {});
    render.cancel();
    expect(cancelled).toEqual([0]);
    expect(render.pending).toBe(false);
  });
});
