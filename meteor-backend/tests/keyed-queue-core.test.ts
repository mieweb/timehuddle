/**
 * Unit tests for keyed-queue-core (server/keyed-queue-core.js): work for one key runs in order.
 */
import { describe, it, expect } from 'vitest';

import { createKeyedQueue } from '../server/keyed-queue-core';

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createKeyedQueue', () => {
  it('runs work for one key in order, even when the first is slower', async () => {
    const run = createKeyedQueue();
    const log: string[] = [];
    const first = run('u1', async () => {
      await later(30);
      log.push('first');
    });
    const second = run('u1', async () => {
      log.push('second');
    });
    await Promise.all([first, second]);
    expect(log).toEqual(['first', 'second']);
  });

  it('runs work for different keys at once', async () => {
    const run = createKeyedQueue();
    const log: string[] = [];
    const slow = run('u1', async () => {
      await later(30);
      log.push('u1');
    });
    const quick = run('u2', async () => {
      log.push('u2');
    });
    await Promise.all([slow, quick]);
    expect(log).toEqual(['u2', 'u1']);
  });

  it('does not let one failure stop the work queued behind it', async () => {
    const run = createKeyedQueue();
    const failed = run('u1', async () => {
      throw new Error('apns down');
    });
    const next = run('u1', async () => 'sent');
    await expect(failed).rejects.toThrow('apns down');
    await expect(next).resolves.toBe('sent');
  });
});
