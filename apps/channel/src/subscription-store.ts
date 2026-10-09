/** @accord/channel — Channels state store for the direct Slack transport.
 *
 * The direct transport keeps Channels state in process memory, so a restart forgets which threads
 * called `thread.subscribe()`. In Accord a thread is subscribed exactly when the application has
 * enrolled it, and enrollment is durable in PostgreSQL. This store answers a subscription lookup
 * that memory cannot answer from `getThreadView(...).enrolled`, so follow-up messages in an
 * enrolled thread keep reaching the agent after a restart instead of falling into triage.
 *
 * Everything else (dedup, locks, queues, lists, other keys) is delegated unchanged.
 */
import { MemoryStore, type StateStore } from '@copilotkit/channels';
import type { ApplicationPort } from '@accord/contracts';

const SUBSCRIPTION_PREFIX = 'sub:';
const SLACK_TS = /^\d+\.\d+$/;

export interface EnrollmentStoreOptions {
  app: Pick<ApplicationPort, 'getThreadView'>;
  teamId: string;
  /** The single allowed channel. Other conversations are never enrolled, so they are not looked up. */
  channelId: string;
  inner?: StateStore;
}

/** The Accord thread for a Channels subscription key (`sub:<channel>::<rootTs>`), or null. */
export function threadRefFromSubscriptionKey(
  key: string,
  allowed: { teamId: string; channelId: string },
): { teamId: string; channelId: string; rootTs: string } | null {
  if (!key.startsWith(SUBSCRIPTION_PREFIX)) return null;
  const parts = key.slice(SUBSCRIPTION_PREFIX.length).split('::');
  if (parts.length !== 2) return null;
  const [channelId, rootTs] = parts;
  if (channelId !== allowed.channelId || !SLACK_TS.test(rootTs)) return null;
  return { teamId: allowed.teamId, channelId, rootTs };
}

export function createEnrollmentBackedStore(options: EnrollmentStoreOptions): StateStore {
  const inner = options.inner ?? new MemoryStore();
  const allowed = { teamId: options.teamId, channelId: options.channelId };

  return {
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        const local = await inner.kv.get<T>(key);
        if (local !== undefined) return local;
        const thread = threadRefFromSubscriptionKey(key, allowed);
        if (!thread) return undefined;
        // A lookup failure propagates: reporting "not subscribed" for an enrolled thread would
        // silently route its follow-ups to triage.
        const view = await options.app.getThreadView(thread);
        if (!view.enrolled) return undefined;
        await inner.kv.set(key, true);
        return true as T;
      },
      set: (key, value, ttlMs) => inner.kv.set(key, value, ttlMs),
      async delete(key: string): Promise<void> {
        // An explicit unsubscribe must win over durable enrollment, so remember it in memory.
        if (threadRefFromSubscriptionKey(key, allowed)) {
          await inner.kv.set(key, false);
          return;
        }
        await inner.kv.delete(key);
      },
      consume: (key) => inner.kv.consume(key),
    },
    list: inner.list,
    lock: inner.lock,
    dedup: inner.dedup,
    queue: inner.queue,
  };
}
