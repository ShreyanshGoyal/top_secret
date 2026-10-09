import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ThreadRef, ThreadView } from '@accord/contracts';
import { createEnrollmentBackedStore, threadRefFromSubscriptionKey } from '../subscription-store.js';

const allowed = { teamId: 'T0ACCORD', channelId: 'C0ACCORD' };
const ROOT = '1757635200.000100';

function enrollmentApp(enrolled: Set<string>) {
  const lookups: ThreadRef[] = [];
  return {
    lookups,
    app: {
      async getThreadView(thread: ThreadRef): Promise<ThreadView> {
        lookups.push(thread);
        return { thread, enrolled: enrolled.has(thread.rootTs), contextRevision: 0, decision: null, finding: null, publicationPending: false };
      },
    },
  };
}

describe('threadRefFromSubscriptionKey', () => {
  it('maps a Channels subscription key in the allowed channel to its Accord thread', () => {
    assert.deepEqual(threadRefFromSubscriptionKey(`sub:C0ACCORD::${ROOT}`, allowed), { teamId: 'T0ACCORD', channelId: 'C0ACCORD', rootTs: ROOT });
  });

  it('rejects other keys, other channels and non-timestamp scopes', () => {
    assert.equal(threadRefFromSubscriptionKey(`dedup:C0ACCORD::${ROOT}`, allowed), null);
    assert.equal(threadRefFromSubscriptionKey(`sub:C0FOREIGN::${ROOT}`, allowed), null);
    assert.equal(threadRefFromSubscriptionKey('sub:C0ACCORD::__dm__', allowed), null);
    assert.equal(threadRefFromSubscriptionKey(`sub:C0ACCORD::${ROOT}::extra`, allowed), null);
  });
});

describe('createEnrollmentBackedStore', () => {
  it('reports an enrolled thread as subscribed after a restart (empty memory)', async () => {
    const { app, lookups } = enrollmentApp(new Set([ROOT]));
    const store = createEnrollmentBackedStore({ app, ...allowed });

    assert.equal(await store.kv.get(`sub:C0ACCORD::${ROOT}`), true);
    assert.equal(lookups.length, 1);
    // Cached after the first durable lookup.
    assert.equal(await store.kv.get(`sub:C0ACCORD::${ROOT}`), true);
    assert.equal(lookups.length, 1);
  });

  it('reports an unenrolled thread as not subscribed and does not cache the miss', async () => {
    const enrolled = new Set<string>();
    const { app, lookups } = enrollmentApp(enrolled);
    const store = createEnrollmentBackedStore({ app, ...allowed });

    assert.equal(await store.kv.get(`sub:C0ACCORD::${ROOT}`), undefined);
    enrolled.add(ROOT);
    assert.equal(await store.kv.get(`sub:C0ACCORD::${ROOT}`), true);
    assert.equal(lookups.length, 2);
  });

  it('answers from memory without a durable lookup when the thread subscribed in this process', async () => {
    const { app, lookups } = enrollmentApp(new Set());
    const store = createEnrollmentBackedStore({ app, ...allowed });

    await store.kv.set(`sub:C0ACCORD::${ROOT}`, true);
    assert.equal(await store.kv.get(`sub:C0ACCORD::${ROOT}`), true);
    assert.equal(lookups.length, 0);
  });

  it('lets an explicit unsubscribe win over durable enrollment', async () => {
    const { app } = enrollmentApp(new Set([ROOT]));
    const store = createEnrollmentBackedStore({ app, ...allowed });

    await store.kv.set(`sub:C0ACCORD::${ROOT}`, true);
    await store.kv.delete(`sub:C0ACCORD::${ROOT}`);
    assert.notEqual(await store.kv.get(`sub:C0ACCORD::${ROOT}`), true);
  });

  it('never looks up conversations outside the allowed channel or non-subscription keys', async () => {
    const { app, lookups } = enrollmentApp(new Set([ROOT]));
    const store = createEnrollmentBackedStore({ app, ...allowed });

    assert.equal(await store.kv.get(`sub:C0FOREIGN::${ROOT}`), undefined);
    assert.equal(await store.kv.get('state:C0ACCORD::1757635200.000100'), undefined);
    assert.equal(lookups.length, 0);
  });

  it('propagates a durable lookup failure instead of reporting "not subscribed"', async () => {
    const store = createEnrollmentBackedStore({
      app: { getThreadView: async () => { throw new Error('database unavailable'); } },
      ...allowed,
    });
    await assert.rejects(() => store.kv.get(`sub:C0ACCORD::${ROOT}`), /database unavailable/);
  });

  it('delegates ordinary keys, dedup, locks, lists and queues to the inner store', async () => {
    const { app } = enrollmentApp(new Set());
    const store = createEnrollmentBackedStore({ app, ...allowed });

    await store.kv.set('k', { a: 1 });
    assert.deepEqual(await store.kv.get('k'), { a: 1 });
    assert.deepEqual(await store.kv.consume('k'), { a: 1 });
    assert.equal(await store.kv.get('k'), undefined);
    await store.kv.set('gone', 1);
    await store.kv.delete('gone');
    assert.equal(await store.kv.get('gone'), undefined);

    assert.equal(await store.dedup.seen('d', 60_000), false);
    assert.equal(await store.dedup.seen('d', 60_000), true);

    const lock = await store.lock.acquire('l');
    assert.ok(lock);
    assert.equal(await store.lock.acquire('l'), null);
    await store.lock.release('l', lock.token);
    assert.ok(await store.lock.acquire('l'));

    assert.equal(await store.list.append('list', 'x'), 1);
    assert.deepEqual(await store.list.range('list'), ['x']);

    assert.equal(await store.queue.enqueue('q', 'job'), 1);
    assert.equal(await store.queue.dequeue('q'), 'job');
  });
});
