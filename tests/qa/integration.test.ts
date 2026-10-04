/** QA integration suite: real PostgreSQL (pgvector) and real ClickHouse, no doubles for either.
 *
 * Prerequisites (macOS or Windows, same as README step 5):
 *   docker compose -f infra/compose.yaml up -d      # PostgreSQL + ClickHouse, wait for "healthy"
 *   the accord_runtime ClickHouse user created (README step 5) and `npm run demo:seed` applied
 *   .env with ACCORD_TEST_DATABASE_URL (or DATABASE_URL), CLICKHOUSE_URL, CLICKHOUSE_DATABASE,
 *   CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, ACCORD_DATASET_VERSION
 *
 * Run:  node --env-file=.env --import tsx --test tests/qa/integration.test.ts
 *
 * Every suite that writes creates its own throwaway PostgreSQL schema and drops it afterwards, so it
 * never touches the dev tables even when ACCORD_TEST_DATABASE_URL points at the dev database.
 * A suite whose configuration is missing is SKIPPED with the missing variable named, never passed.
 * Tests assert the intended behaviour from AGENTS.md / README / docs/build-spec; a failing test here
 * is a product finding, not a test to be loosened.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { AccordError, CONTRACT_VERSION, policyIntentHash } from '@accord/contracts';
import type { ImpactPort, ImpactRequest, InboundEvent, SlackMessage, ThreadRef } from '@accord/contracts';
import { createStore, SlackThreadKnowledgeService } from '@accord/store';
import type { EmbeddingPort, StorePort } from '@accord/store';
import { createApplication, processContext, publishPending, reconcile, runInvestigation } from '@accord/core';
import { createImpactPort } from '@accord/data-impact';
import { createPrivacyPort } from '@accord/privacy';
import {
  AS_OF, DATASET, INTENT_90, OWNER, REPOSITORY, THREAD, baseDeps, fakeImpact, fakeModel, fakePublisher,
  fakeRepository, fakeScheduler, impactReport, inbound, interpretation,
} from '../../packages/accord-core/test/harness.js';
import { KnowledgeServices } from '../../apps/channel/src/knowledge-base.js';

const env = process.env;
const PG_URL = env['ACCORD_TEST_DATABASE_URL'] ?? env['DATABASE_URL'];
const PG_SKIP = PG_URL ? false : 'missing ACCORD_TEST_DATABASE_URL (or DATABASE_URL)';
const CH_MISSING = ['CLICKHOUSE_URL', 'CLICKHOUSE_DATABASE', 'CLICKHOUSE_USER', 'CLICKHOUSE_PASSWORD', 'ACCORD_DATASET_VERSION'].filter((name) => !env[name]);
const CH_SKIP = CH_MISSING.length ? `missing ${CH_MISSING.join(', ')}` : false;

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

async function adminQuery(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}

interface Schema { name: string; url: string; store: StorePort; pool: pg.Pool; close(): Promise<void> }

/** Isolated schema per suite. `public` stays on the search_path so an already-installed pgvector
 * extension resolves; the dedicated migration test below covers the isolated-path case. */
async function openSchema(includePublic = true): Promise<Schema> {
  const name = `accord_qa_${randomBytes(5).toString('hex')}`;
  await adminQuery(`CREATE SCHEMA ${name}`);
  const url = new URL(PG_URL!);
  url.searchParams.set('options', `-csearch_path=${name}${includePublic ? ',public' : ''}`);
  const store = createStore({ databaseUrl: url.toString(), maxConnections: 8, statementTimeoutMs: 15_000 });
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  return {
    name, url: url.toString(), store, pool,
    async close() {
      await store.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
      await adminQuery(`DROP SCHEMA ${name} CASCADE`);
    },
  };
}

let tsCounter = 0;
/** Unique, strictly increasing Slack timestamps so every test gets its own thread. */
function nextTs(): string {
  tsCounter += 1;
  return `${1_800_000_000 + Math.floor(Date.now() / 1000) % 100_000}.${String(tsCounter).padStart(6, '0')}`;
}

function event(thread: ThreadRef, options: { key?: string; text?: string; wasMention?: boolean; authorId?: string } = {}): InboundEvent {
  const ts = nextTs();
  const message: SlackMessage = {
    id: `${thread.teamId}:${thread.channelId}:${ts}`, ts, authorId: options.authorId ?? OWNER,
    text: options.text ?? 'free verified university accounts get 90 days', permalink: null, editedTs: null,
  };
  return {
    contractVersion: CONTRACT_VERSION, eventKey: options.key ?? `ev-${randomUUID()}`, kind: 'message', thread,
    message, snapshot: [message], snapshotComplete: true, receivedAt: AS_OF, wasMention: options.wasMention ?? true,
  };
}

const freshThread = (): ThreadRef => ({ ...THREAD, rootTs: nextTs() });

async function seedConfirmed(store: StorePort, thread = freshThread()) {
  const accepted = await store.acceptEvent(event(thread));
  const decision = await store.appendDecisionVersion(accepted.threadId!, {
    decisionId: null, status: 'confirmed', intent: INTENT_90, intentHash: policyIntentHash(INTENT_90), ownerId: OWNER,
    sourceMessageIds: [], confirmedBy: OWNER, confirmedAt: AS_OF, contextRevision: accepted.contextRevision!,
  });
  return { thread, threadId: accepted.threadId!, decisionId: decision!.id, version: decision!.version, contextRevision: accepted.contextRevision! };
}

function draft(seeded: Awaited<ReturnType<typeof seedConfirmed>>, overrides: Record<string, unknown> = {}) {
  return {
    decisionId: seeded.decisionId, decisionVersion: seeded.version, contextRevision: seeded.contextRevision, run: null,
    status: 'needs_clarification' as const, title: 'question', summary: 'waiting', question: 'which accounts?',
    repository: null, impact: null, verification: null, evidence: [], limitations: [], ...overrides,
  };
}

/** Rejects unless `promise` is still pending after `ms`, i.e. it is genuinely blocked. */
async function stillPendingAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await sleep(ms);
  return !settled;
}

const impactRequest = (datasetVersion = env['ACCORD_DATASET_VERSION']!): ImpactRequest => ({
  run: { investigationId: randomUUID(), decisionId: randomUUID(), decisionVersion: 1, contextRevision: 1, datasetVersion, asOf: AS_OF, mode: 'baseline' },
  intent: INTENT_90,
  observedProjection: { schemaVersion: 1, defaultDays: 30, rules: [] },
  baselineProjection: { schemaVersion: 1, defaultDays: 30, rules: [] },
  repositoryEvidenceIds: ['code:policy'],
});

function realImpact(overrides: Partial<{ url: string; password: string; database: string }> = {}): ImpactPort {
  const datasetVersion = env['ACCORD_DATASET_VERSION']!;
  const privacy = createPrivacyPort({ teamId: THREAD.teamId, channelId: THREAD.channelId, repository: REPOSITORY, datasetVersion, knownSecretValues: [env['CLICKHOUSE_PASSWORD'] ?? ''] });
  return createImpactPort({
    url: overrides.url ?? env['CLICKHOUSE_URL']!, database: overrides.database ?? env['CLICKHOUSE_DATABASE']!,
    username: env['CLICKHOUSE_USER']!, password: overrides.password ?? env['CLICKHOUSE_PASSWORD']!, allowedDatasetVersion: datasetVersion,
  }, { privacy, clock: { now: () => AS_OF }, logger: { info: () => undefined, error: () => undefined } });
}

async function runtimeQuery(sql: string, extraParams: Record<string, string> = {}): Promise<{ ok: boolean; body: string }> {
  const url = new URL(env['CLICKHOUSE_URL']!);
  url.searchParams.set('database', env['CLICKHOUSE_DATABASE']!);
  for (const [key, value] of Object.entries(extraParams)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    method: 'POST', body: sql,
    headers: { authorization: `Basic ${Buffer.from(`${env['CLICKHOUSE_USER']}:${env['CLICKHOUSE_PASSWORD']}`).toString('base64')}` },
  });
  return { ok: response.ok, body: (await response.text()).trim() };
}

// ---------------------------------------------------------------------------------------------
// 1. Migrations
// ---------------------------------------------------------------------------------------------

describe('PostgreSQL migrations', { skip: PG_SKIP }, () => {
  test('migrating twice is a no-op: same version, no duplicated history rows', async () => {
    const schema = await openSchema();
    try {
      const first = await schema.store.migrate();
      const second = await schema.store.migrate();
      assert.equal(second.appliedVersion, first.appliedVersion);
      const rows = await schema.pool.query<{ n: string }>('SELECT count(*)::text AS n FROM schema_migrations');
      assert.equal(Number(rows.rows[0]!.n), first.appliedVersion);
    } finally { await schema.close(); }
  });

  test('two processes migrating a fresh database at the same time both succeed', async () => {
    // e.g. `npm run db:migrate` started twice, or two deploy hooks. Needs an advisory lock.
    const schema = await openSchema();
    const twin = createStore({ databaseUrl: schema.url, maxConnections: 2, statementTimeoutMs: 15_000 });
    try {
      const results = await Promise.allSettled([schema.store.migrate(), twin.migrate()]);
      const failures = results.filter((result) => result.status === 'rejected').map((result) => String((result as PromiseRejectedResult).reason?.cause ?? (result as PromiseRejectedResult).reason));
      assert.deepEqual(failures, [], 'concurrent migrators must serialize instead of colliding');
    } finally { await twin.close(); await schema.close(); }
  });

  test('migrations apply in an isolated schema when pgvector is already installed in the database', async () => {
    // Exactly what packages/accord-store/test/support.ts does: search_path is ONLY the test schema.
    // After `npm run db:migrate` the extension lives in `public`, so migration 003 must still resolve `vector`.
    await adminQuery('CREATE EXTENSION IF NOT EXISTS vector');
    const schema = await openSchema(false);
    try {
      await assert.doesNotReject(() => schema.store.migrate(), 'migration 003 must not depend on pgvector being on the search_path');
    } finally { await schema.close(); }
  });
});

// ---------------------------------------------------------------------------------------------
// 2. Store concurrency, fencing and data integrity
// ---------------------------------------------------------------------------------------------

describe('PostgreSQL store under real concurrency', { skip: PG_SKIP }, () => {
  let db: Schema;
  before(async () => { db = await openSchema(); await db.store.migrate(); });
  after(async () => { await db?.close(); });

  test('50 concurrent deliveries of one Slack event are accepted exactly once', async () => {
    const thread = freshThread();
    const one = event(thread);
    const results = await Promise.all(Array.from({ length: 50 }, () => db.store.acceptEvent(one)));
    assert.equal(results.filter((result) => result.accepted && !result.duplicate).length, 1);
    assert.equal((await db.store.getThreadView(thread)).contextRevision, 1);
    const intents = await db.pool.query('SELECT 1 FROM job_intents WHERE logical_key LIKE $1', [`context:${results[0]!.threadId}:%`]);
    assert.equal(intents.rowCount, 1);
  });

  test('25 distinct concurrent messages in one thread get contiguous, unique context revisions', async () => {
    const thread = freshThread();
    await db.store.acceptEvent(event(thread));
    const results = await Promise.all(Array.from({ length: 25 }, () => db.store.acceptEvent(event(thread, { wasMention: false }))));
    const revisions = results.map((result) => result.contextRevision!).sort((a, b) => a - b);
    assert.deepEqual(revisions, Array.from({ length: 25 }, (_, index) => index + 2), 'no lost update, no duplicated revision');
    assert.equal((await db.store.getThreadView(thread)).contextRevision, 26);
  });

  test('20 concurrent job intents with one logical key collapse into a single row', async () => {
    const logicalKey = `investigate:${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 20 }, () => db.store.enqueueJobIntent({ logicalKey, taskType: 'accord-investigate', payload: { a: 1 } })));
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.equal(new Set(results.map((result) => result.intent.id)).size, 1);
    assert.equal((await db.pool.query('SELECT 1 FROM job_intents WHERE logical_key = $1', [logicalKey])).rowCount, 1);
  });

  test('10 workers racing one outbox row: exactly one lease, and an expired lease is taken over cleanly', async () => {
    const seeded = await seedConfirmed(db.store);
    const outcome = await db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded) });
    const publicationId = outcome.publication!.id;
    const claims = await Promise.all(Array.from({ length: 10 }, (_, index) => db.store.claimOutboxRow({ publicationId, leaseOwner: `w${index}`, leaseMs: 60_000 })));
    assert.equal(claims.filter((row) => row !== null).length, 1);

    const winner = claims.find((row) => row !== null)!;
    await db.pool.query("UPDATE outbox SET lease_until = now() - interval '1 second' WHERE id = $1", [publicationId]);
    const takeover = await db.store.claimOutboxRow({ publicationId, leaseOwner: 'w-new', leaseMs: 60_000 });
    assert.ok(takeover, 'an expired lease must be reclaimable');
    assert.equal((await db.store.readOutboxRow(publicationId))?.leaseOwner, 'w-new');
    assert.notEqual(winner.leaseOwner, 'w-new');
  });

  test('a zombie worker whose lease expired cannot overwrite the new owner\'s delivery result', async () => {
    const seeded = await seedConfirmed(db.store);
    const outcome = await db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded) });
    const publicationId = outcome.publication!.id;
    assert.ok(await db.store.claimOutboxRow({ publicationId, leaseOwner: 'zombie', leaseMs: 60_000 }));
    await db.pool.query("UPDATE outbox SET lease_until = now() - interval '1 second' WHERE id = $1", [publicationId]);
    assert.ok(await db.store.claimOutboxRow({ publicationId, leaseOwner: 'live', leaseMs: 60_000 }));
    await db.store.completeDelivery({ publicationId, status: 'delivered', deliveredTs: '1757635400.000100', error: null, retryAfterMs: null });

    // The zombie wakes up after a timeout and reports its stale outcome.
    await db.store.completeDelivery({ publicationId, status: 'retryable', deliveredTs: null, error: 'timeout', retryAfterMs: 1 });
    assert.equal((await db.store.readOutboxRow(publicationId))?.status, 'delivered', 'completion must be fenced by the current lease owner');
  });

  test('commitFinding holds the thread lock: a revision bump that wins the lock fences the result', async () => {
    const seeded = await seedConfirmed(db.store);
    const blocker = await db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM threads WHERE id = $1 FOR UPDATE', [seeded.threadId]);
      const pending = db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded) });
      assert.equal(await stillPendingAfter(pending, 300), true, 'commitFinding must wait for the thread row lock');
      await blocker.query('UPDATE threads SET context_revision = context_revision + 1 WHERE id = $1', [seeded.threadId]);
      await blocker.query('COMMIT');
      const outcome = await pending;
      assert.equal(outcome.committed, false);
      assert.equal(outcome.reason, 'superseded');
    } finally { blocker.release(); }
  });

  test('interleaved: 20 rounds of a new message racing a finding commit never leave a stale current finding', async () => {
    for (let round = 0; round < 20; round += 1) {
      const seeded = await seedConfirmed(db.store);
      await Promise.all([
        db.store.acceptEvent(event(seeded.thread, { wasMention: false })),
        db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded) }),
      ]);
      const outbox = await db.pool.query<{ expected_context: number }>('SELECT expected_context FROM outbox WHERE thread_id = $1', [seeded.threadId]);
      const view = await db.store.getThreadView(seeded.thread);
      // A finding may exist (it won the lock first) but it must describe the revision it was computed for,
      // and the view must never present it as current for the newer revision.
      for (const row of outbox.rows) assert.equal(row.expected_context, seeded.contextRevision);
      if (view.finding) assert.equal(view.finding.contextRevision, seeded.contextRevision);
      assert.equal(view.contextRevision, seeded.contextRevision + 1);
    }
  });

  test('unknown impact counts persist as JSON null, never 0', async () => {
    const seeded = await seedConfirmed(db.store);
    const run = { investigationId: randomUUID(), decisionId: seeded.decisionId, decisionVersion: seeded.version, contextRevision: seeded.contextRevision, datasetVersion: DATASET, asOf: AS_OF, mode: 'baseline' as const };
    const unknown = impactReport(run, {
      status: 'unavailable', eligibleAccounts: null, eligibleRecords: null, observedSelectedInScope: null, intendedSelectedInScope: null,
      prematurelySelectedRecords: null, prematurelySelectedAccounts: null, overRetainedRecords: null, outOfScopeChangedRecords: null,
      observedSelectedTotal: null, intendedSelectedTotal: null, queryId: null, error: { code: 'PROVIDER_ERROR', message: 'down', retryable: true },
    });
    const outcome = await db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded, { status: 'impact_unverified', question: null, impact: unknown }) });
    assert.equal(outcome.committed, true);
    const raw = await db.pool.query<{ t: string }>("SELECT jsonb_typeof(payload->'impact'->'prematurelySelectedRecords') AS t FROM findings WHERE id = $1", [outcome.finding!.id]);
    assert.equal(raw.rows[0]!.t, 'null');
    assert.equal((await db.store.readFinding(outcome.finding!.id))?.impact?.prematurelySelectedRecords, null);
  });

  test('persisted JSON is re-validated strictly: a tampered finding row is refused, not returned', async () => {
    const seeded = await seedConfirmed(db.store);
    const outcome = await db.store.commitFinding({ threadId: seeded.threadId, now: AS_OF, finding: draft(seeded) });
    await db.pool.query(`UPDATE findings SET payload = payload || '{"injected":"x"}'::jsonb WHERE id = $1`, [outcome.finding!.id]);
    await assert.rejects(() => db.store.readFinding(outcome.finding!.id));
  });

  test('the store itself refuses a payload it could never read back (31 000 chars > contract limit)', async () => {
    // readEvent re-validates against InboundEventSchema; persisting what fails that schema poisons the row.
    const one = event(freshThread(), { text: 'z'.repeat(31_000) });
    const written = await db.store.acceptEvent(one).then(() => true, () => false);
    if (written) await assert.doesNotReject(() => db.store.readEvent(one.eventKey), 'an accepted row must be readable');
  });

  test('unicode, emoji, RTL and 30 000-character messages round-trip byte for byte', async () => {
    const texts = ['naïve café 日本語 👩🏽‍💻🚀 مرحبا ​ zero-width', 'x'.repeat(29_990) + '🎉🎉🎉', "'; DROP TABLE threads; --"];
    for (const text of texts) {
      const one = event(freshThread(), { text });
      await db.store.acceptEvent(one);
      assert.equal((await db.store.readEvent(one.eventKey))?.message.text, text);
    }
  });

  // Ingress validation lives in ApplicationPort.acceptEvent, so these two go through the real ingress.
  const ingress = () => createApplication({ ...baseDeps(), store: db.store });

  test('a message over the 30 000-character contract limit is refused at ingress with a validation error', async () => {
    await assert.rejects(() => ingress().acceptEvent(event(freshThread(), { text: 'y'.repeat(30_001) })), (error: unknown) => error instanceof AccordError && error.public.code === 'INVALID_INPUT');
  });

  test('a message containing a NUL character is stored or refused cleanly at ingress, never an opaque database error', async () => {
    const one = event(freshThread(), { text: 'before\u0000after' });
    try {
      await ingress().acceptEvent(one);
    } catch (error) {
      assert.ok(error instanceof AccordError && error.public.code === 'INVALID_INPUT', `got ${error instanceof AccordError ? error.public.message : String(error)}`);
    }
  });

  test('performance: 500 events across 50 threads land with no lost rows or deadlocks in < 60 s', async () => {
    const threads = Array.from({ length: 50 }, freshThread);
    const started = Date.now();
    const results = await Promise.all(threads.flatMap((thread) => Array.from({ length: 10 }, (_, index) => db.store.acceptEvent(event(thread, { wasMention: index === 0 })))));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 60_000, `took ${elapsed} ms`);
    // A non-mention may legitimately race ahead of the enrolling mention and be ignored; nothing may be lost or doubled.
    for (const thread of threads) {
      const view = await db.store.getThreadView(thread);
      const accepted = await db.pool.query("SELECT count(*)::int AS n FROM inbound_events e JOIN threads t ON t.id = e.thread_id WHERE t.root_ts = $1 AND e.status <> 'ignored'", [thread.rootTs]);
      assert.equal(view.contextRevision, accepted.rows[0]!.n, `revision must equal the accepted event count for ${thread.rootTs}`);
    }
    assert.equal(results.filter((result) => result.duplicate).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// 3. Core jobs wired to the real store (and real ClickHouse when configured)
// ---------------------------------------------------------------------------------------------

describe('Core pipeline on the real store', { skip: PG_SKIP }, () => {
  let db: Schema;
  before(async () => { db = await openSchema(); await db.store.migrate(); });
  after(async () => { await db?.close(); });

  function countingImpact(): ImpactPort & { calls: number } {
    const inner = CH_SKIP ? fakeImpact() : realImpact();
    const port = { calls: 0, async analyze(input: ImpactRequest) { port.calls += 1; return inner.analyze(input); } };
    return port;
  }

  async function confirmedThread(impact: ImpactPort) {
    const deps = { ...baseDeps(), store: db.store, model: fakeModel([interpretation({ disposition: 'confirm', intent: INTENT_90 })]), repository: fakeRepository(), impact };
    const thread = freshThread();
    const mention = { ...inbound('Free verified university accounts get 90 days for existing records now.', { wasMention: true }), thread };
    const receipt = await createApplication(deps).acceptEvent(mention);
    const threadRow = await db.store.getThreadRow(thread);
    await processContext(deps, { threadId: threadRow!.id, eventKey: mention.eventKey, contextRevision: receipt.contextRevision! });
    const view = await db.store.getThreadView(thread);
    const intent = await db.pool.query<{ payload: { investigationId: string; decisionId: string; decisionVersion: number; contextRevision: number; pullRequestUrl: string | null } }>(
      "SELECT payload FROM job_intents WHERE task_type = 'accord-investigate' AND payload->>'decisionId' = $1", [view.decision!.id],
    );
    assert.equal(intent.rowCount, 1, 'confirmation schedules exactly one investigation');
    return { deps, thread, threadId: threadRow!.id, payload: { ...intent.rows[0]!.payload, pullRequestUrl: intent.rows[0]!.payload.pullRequestUrl ?? null } };
  }

  test(`mention → confirm → investigate → publish yields the 7-record / 2-account conflict${CH_SKIP ? ' (ClickHouse faked: ' + CH_SKIP + ')' : ' from real ClickHouse'}`, async () => {
    const impact = countingImpact();
    const { deps, thread, threadId, payload } = await confirmedThread(impact);
    await runInvestigation(deps, payload);
    const view = await db.store.getThreadView(thread);
    assert.equal(view.finding?.status, 'confirmed_conflict');
    assert.equal(view.finding?.impact?.prematurelySelectedRecords, 7);
    assert.equal(view.finding?.impact?.prematurelySelectedAccounts, 2);

    const publisher = fakePublisher([{ status: 'delivered', ts: '1757635400.000100' }]);
    const pending = await db.pool.query<{ id: string }>("SELECT id FROM outbox WHERE thread_id = $1 AND status = 'pending'", [threadId]);
    assert.equal(pending.rowCount, 1);
    await publishPending({ ...baseDeps(), store: db.store, publisher, render: () => 'Accord finding', leaseOwner: 'qa-worker' }, pending.rows[0]!.id);
    assert.equal(publisher.sent.length, 1);
    assert.equal((await db.store.readOutboxRow(pending.rows[0]!.id))?.status, 'delivered');
  });

  test('a Trigger retry of a finished investigation reuses checkpoints and publishes nothing new', async () => {
    const impact = countingImpact();
    const { deps, threadId, payload } = await confirmedThread(impact);
    await runInvestigation(deps, payload);
    await runInvestigation(deps, payload);
    assert.equal(impact.calls, 1, 'the paid ClickHouse step must not run twice');
    const outbox = await db.pool.query('SELECT 1 FROM outbox WHERE thread_id = $1', [threadId]);
    assert.equal(outbox.rowCount, 1, 'a retry must not enqueue a second Slack publication');
  });

  test('three concurrent executions of one investigation produce one finding and one publication', async () => {
    const impact = countingImpact();
    const { deps, threadId, payload } = await confirmedThread(impact);
    await Promise.allSettled([runInvestigation(deps, payload), runInvestigation(deps, payload), runInvestigation(deps, payload)]);
    const findings = await db.pool.query<{ revision: number }>('SELECT revision FROM findings WHERE thread_id = $1', [threadId]);
    const outbox = await db.pool.query('SELECT 1 FROM outbox WHERE thread_id = $1', [threadId]);
    assert.equal(findings.rowCount, 1);
    assert.equal(outbox.rowCount, 1, 'duplicate concurrent runs must not double-post to Slack');
  });

  test('a message that arrives before the investigation finishes fences its result', async () => {
    const impact = countingImpact();
    const { deps, thread, payload } = await confirmedThread(impact);
    await createApplication(deps).acceptEvent({ ...inbound('Actually, hold on — legal has not signed off.'), thread });
    await runInvestigation(deps, payload);
    const view = await db.store.getThreadView(thread);
    assert.ok(view.finding === null || view.finding.contextRevision === view.contextRevision, 'no stale finding may be current');
    assert.notEqual(view.finding?.status, 'confirmed_conflict');
  });

  test('two overlapping reconcile sweeps re-dispatch a stranded intent under one idempotency key', async () => {
    const failing = { async dispatch(): Promise<{ triggerRunId: string }> { throw new AccordError({ code: 'PROVIDER_ERROR', message: 'trigger down', retryable: true }); } };
    const thread = freshThread();
    const deps = { ...baseDeps(), store: db.store };
    await createApplication({ ...deps, scheduler: failing }).acceptEvent({ ...inbound('hello @accord', { wasMention: true }), thread });
    const scheduler = fakeScheduler();
    await Promise.all([reconcile({ ...deps, scheduler }), reconcile({ ...deps, scheduler })]);
    const threadRow = await db.store.getThreadRow(thread);
    const mine = scheduler.dispatched.filter((key) => key.startsWith(`context:${threadRow!.id}`));
    assert.ok(mine.length >= 1);
    assert.equal(new Set(mine).size, 1, 'every redispatch must reuse the same logical key (Trigger idempotency key)');
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Slack semantic knowledge graph (migration 003, pgvector)
// ---------------------------------------------------------------------------------------------

/** Deterministic 768-dimension embedding: identical text ⇒ identical vector. */
function fakeEmbedding(options: { dimensions?: number; fail?: boolean } = {}): EmbeddingPort & { calls: number } {
  const port = {
    model: 'qa-embedding', dimensions: 768, calls: 0,
    async embed(text: string) {
      port.calls += 1;
      if (options.fail) throw new Error('provider down');
      const seed = createHash('sha256').update(text).digest();
      return Array.from({ length: options.dimensions ?? 768 }, (_, index) => ((seed[index % 32]! + 1) * (index + 1)) % 997 / 997 + 0.001);
    },
  };
  return port;
}

const slackMessage = (ts: string, text: string, authorId = 'U0QA'): SlackMessage => ({ id: `T:C:${ts}`, ts, authorId, text, permalink: null, editedTs: null });

describe('Slack semantic knowledge graph', { skip: PG_SKIP }, () => {
  let db: Schema;
  const services: SlackThreadKnowledgeService[] = [];
  const service = (teamId: string, channelId: string, embedding: EmbeddingPort = fakeEmbedding()) => {
    const created = new SlackThreadKnowledgeService({ databaseUrl: db.url, teamId, channelId, embedding, sanitize: (text) => text });
    services.push(created);
    return created;
  };
  before(async () => { db = await openSchema(); await db.store.migrate(); });
  after(async () => { for (const created of services) await created.close().catch(() => undefined); await db?.close(); });

  test('the same message enqueued 10 times concurrently is one queue row', async () => {
    const svc = service('T_A', `C_${randomUUID()}`);
    const message = slackMessage(nextTs(), 'dup message');
    await Promise.all(Array.from({ length: 10 }, () => svc.enqueue(message.ts, message)));
    assert.equal((await db.pool.query('SELECT 1 FROM accord_slack_thread_knowledge_queue WHERE message_ts = $1', [message.ts])).rowCount, 1);
  });

  test('4 concurrent indexers over 200 messages: every message is embedded and indexed exactly once', async () => {
    const embedding = fakeEmbedding();
    const channel = `C_${randomUUID()}`;
    const svc = service('T_A', channel, embedding);
    const root = nextTs();
    for (let index = 0; index < 200; index += 1) await svc.enqueue(root, slackMessage(nextTs(), `message number ${index}`));
    const indexers = [service('T_A', channel, embedding), service('T_A', channel, embedding), service('T_A', channel, embedding), svc];
    let indexed = 0;
    for (let pass = 0; pass < 10; pass += 1) {
      const results = await Promise.all(indexers.map((one) => one.indexPending(50)));
      indexed += results.reduce((sum, result) => sum + result.indexed, 0);
      if (results.every((result) => result.claimed === 0)) break;
    }
    assert.equal(indexed, 200);
    assert.equal(embedding.calls, 200, 'no message is embedded (and billed) twice');
    const nodes = await db.pool.query("SELECT 1 FROM accord_slack_thread_knowledge_nodes WHERE channel_id = $1 AND node_type = 'message'", [channel]);
    assert.equal(nodes.rowCount, 200);
  });

  test('an edited message is re-indexed in place, not duplicated', async () => {
    const svc = service('T_A', `C_${randomUUID()}`);
    const root = nextTs();
    const ts = nextTs();
    await svc.enqueue(root, slackMessage(ts, 'retention is 30 days'));
    await svc.indexPending();
    await svc.enqueue(root, slackMessage(ts, 'retention is 90 days'));
    assert.equal((await svc.indexPending()).indexed, 1);
    const graph = await svc.inspectThread(root);
    assert.equal(graph?.messages.length, 1);
    assert.equal(graph?.messages[0]!.excerpt, 'retention is 90 days');
  });

  test('team and channel scope isolate queue claims, search and thread inspection', async () => {
    const channel = `C_${randomUUID()}`;
    const mine = service('T_A', channel);
    const otherChannel = service('T_A', `${channel}_other`);
    const otherTeam = service('T_B', channel);
    const root = nextTs();
    await mine.enqueue(root, slackMessage(nextTs(), 'secret roadmap for the university plan'));
    assert.equal((await otherChannel.indexPending()).claimed, 0);
    assert.equal((await otherTeam.indexPending()).claimed, 0);
    assert.equal((await mine.indexPending()).indexed, 1);
    assert.equal((await otherChannel.search('secret roadmap for the university plan')).length, 0);
    assert.equal((await otherTeam.search('secret roadmap for the university plan')).length, 0);
    assert.equal(await otherTeam.inspectThread(root), null);
    assert.equal((await mine.search('secret roadmap for the university plan'))[0]?.excerpt, 'secret roadmap for the university plan');
  });

  test('a provider returning the wrong vector dimension defers the row and writes no node', async () => {
    const channel = `C_${randomUUID()}`;
    const svc = service('T_A', channel, fakeEmbedding({ dimensions: 3 }));
    await svc.enqueue(nextTs(), slackMessage(nextTs(), 'wrong dimension'));
    const result = await svc.indexPending();
    assert.deepEqual({ indexed: result.indexed, deferred: result.deferred }, { indexed: 0, deferred: 1 });
    assert.equal((await db.pool.query('SELECT 1 FROM accord_slack_thread_knowledge_nodes WHERE channel_id = $1', [channel])).rowCount, 0);
    await assert.rejects(() => db.pool.query(
      "INSERT INTO accord_slack_thread_knowledge_nodes (id, team_id, channel_id, root_ts, message_ts, author_id, node_key, node_type, content, content_sha256, embedding, embedding_model) VALUES ($1,'T','C','1','1','U','k','message','x',repeat('a',64),'[1,2,3]'::vector,'m')",
      [randomUUID()],
    ), /dimensions/);
  });

  test('a provider outage backs off instead of hot-looping on the next sweep', async () => {
    const svc = service('T_A', `C_${randomUUID()}`, fakeEmbedding({ fail: true }));
    await svc.enqueue(nextTs(), slackMessage(nextTs(), 'outage message'));
    assert.equal((await svc.indexPending()).deferred, 1);
    assert.equal((await svc.indexPending()).claimed, 0, 'the failed row must wait for its retry delay');
  });

  test('reply chronology edges are complete even when messages are indexed out of order', async () => {
    // Happens whenever an earlier reply's embedding is deferred (provider error → backoff) or a
    // concurrent indexer finishes a later reply first: edges are only drawn to an already-indexed predecessor.
    const channel = `C_${randomUUID()}`;
    const svc = service('T_A', channel);
    const root = nextTs();
    const [t1, t2, t3] = [nextTs(), nextTs(), nextTs()];
    for (const ts of [t3, t2, t1]) { await svc.enqueue(root, slackMessage(ts, `reply at ${ts}`)); await svc.indexPending(); }
    const graph = await svc.inspectThread(root);
    const follows = graph!.edges.filter((edge) => edge.type === 'follows').map((edge) => `${edge.fromMessageTs}->${edge.toMessageTs}`).sort();
    assert.deepEqual(follows, [`${t1}->${t2}`, `${t2}->${t3}`]);
  });
});

// ---------------------------------------------------------------------------------------------
// 5. Knowledge base and licence inventory (migration 002)
// ---------------------------------------------------------------------------------------------

describe('Knowledge base and licence inventory', { skip: PG_SKIP }, () => {
  let db: Schema;
  const services: KnowledgeServices[] = [];
  const kb = (channelId: string, teamId = 'T_KB') => {
    const created = new KnowledgeServices({ databaseUrl: db.url, teamId, channelId, sanitize: (text) => text });
    services.push(created);
    return created;
  };
  const textPart = (text: string) => ({ type: 'document', source: { type: 'data', value: Buffer.from(text).toString('base64'), mimeType: 'text/plain' } });
  before(async () => { db = await openSchema(); await db.store.migrate(); });
  after(async () => { for (const created of services) await created.close().catch(() => undefined); await db?.close(); });

  test('the same document uploaded 5 times at once is stored once and every upload succeeds', async () => {
    const svc = kb(`C_${randomUUID()}`);
    const part = textPart(`Legacy Delphi ownership notes ${randomUUID()}`);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => svc.ingestSlackDocument({ part, sourceName: 'notes.txt', uploadedBy: OWNER })));
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(rejected.length, 0, `duplicate uploads must be idempotent, got: ${rejected.map((result) => String((result as PromiseRejectedResult).reason?.message)).join(' | ')}`);
    const created = results.filter((result) => result.status === 'fulfilled' && result.value.created);
    assert.equal(created.length, 1);
  });

  test('documents are invisible to another channel and to another team', async () => {
    const channel = `C_${randomUUID()}`;
    await kb(channel).ingestSlackDocument({ part: textPart('Pascal migration rationale: resolver ownership moved to platform team.'), sourceName: 'pascal.md', uploadedBy: OWNER });
    assert.equal((await kb(channel).search('resolver ownership')).length, 1);
    assert.equal((await kb(`${channel}_x`).search('resolver ownership')).length, 0);
    assert.equal((await kb(channel, 'T_OTHER').search('resolver ownership')).length, 0);
    assert.equal((await kb(`${channel}_x`).listDocuments()).length, 0);
  });

  test('injection- and tsquery-shaped searches are harmless', async () => {
    const svc = kb(`C_${randomUUID()}`);
    for (const query of ["'); DROP TABLE accord_knowledge_chunks; --", '!!! & | ( :* <->', '"unterminated', 'a'.repeat(5_000)]) {
      await assert.doesNotReject(() => svc.search(query), query.slice(0, 40));
    }
    assert.ok((await db.pool.query('SELECT 1 FROM accord_knowledge_chunks LIMIT 1')).rowCount !== null);
  });

  test('licence estimates stay in scope, never combine currencies, and report bad IDs as missing', async () => {
    const channel = `C_${randomUUID()}`;
    const insert = (id: string, channelId: string, currency: string, status = 'active') => db.pool.query(
      `INSERT INTO accord_license_inventory (id, team_id, channel_id, vendor, product, sku, unit_cost_cents, active_seats, assigned_seats, currency, status)
       VALUES ($1, 'T_KB', $2, 'Figma', 'Figma', 'pro', 1500, 3, 3, $3, $4)`, [id, channelId, currency, status],
    );
    const [usd, eur, foreign, suspended] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await insert(usd, channel, 'USD'); await insert(eur, channel, 'EUR'); await insert(foreign, `${channel}_x`, 'USD'); await insert(suspended, channel, 'USD', 'suspended');
    const estimate = await kb(channel).estimateLicenseRemoval([usd, eur, foreign, suspended]);
    assert.deepEqual(estimate.currencyTotals.map((total) => total.currency), ['EUR', 'USD']);
    assert.deepEqual(estimate.currencyTotals.map((total) => total.monthlyCents), [4500, 4500]);
    assert.deepEqual(new Set(estimate.missingIds), new Set([foreign, suspended]));

    // A model-supplied ID that is not a UUID must come back as missing, not crash the tool with a database error.
    const garbage = await kb(channel).estimateLicenseRemoval([usd, 'figma-pro-seat-1']).catch((error: Error) => error);
    assert.ok(!(garbage instanceof Error), `invalid ID crashed the estimate: ${(garbage as Error).message}`);
    assert.deepEqual((garbage as { missingIds: string[] }).missingIds, ['figma-pro-seat-1']);
  });
});

// ---------------------------------------------------------------------------------------------
// 6. ClickHouse: least privilege, read-only enforcement and the demo numbers
// ---------------------------------------------------------------------------------------------

describe('ClickHouse runtime identity and impact analysis', { skip: CH_SKIP }, () => {
  test('the runtime identity reads only the approved view', async () => {
    assert.equal((await runtimeQuery('SELECT count() FROM accord_retention_view')).ok, true);
    for (const sql of [
      'SELECT count() FROM accord_demo.records', 'SELECT count() FROM accord_demo.accounts', 'SELECT * FROM accord_demo.accord_private_operator_notes',
      'SELECT count() FROM system.users', 'SELECT count() FROM system.query_log', 'SELECT count() FROM system.grants', 'SELECT count() FROM system.processes',
      "SELECT * FROM url('http://127.0.0.1:8123/?query=SELECT+1', 'CSV', 'a String')", "SELECT * FROM file('/etc/passwd', 'CSV', 'a String')",
      "SELECT * FROM remote('127.0.0.1', accord_demo.records)",
    ]) assert.equal((await runtimeQuery(sql)).ok, false, `runtime identity must not run: ${sql}`);
  });

  test('the runtime identity cannot write, mutate, DDL, or escalate', async () => {
    for (const sql of [
      "INSERT INTO accord_demo.accord_private_operator_notes SELECT 'probe' WHERE 0", 'ALTER TABLE accord_demo.records DELETE WHERE 1 = 0',
      'TRUNCATE TABLE accord_demo.records', 'CREATE TABLE accord_demo.qa_probe (a UInt8) ENGINE = Memory', 'DROP VIEW accord_demo.accord_retention_view',
      'GRANT SELECT ON accord_demo.records TO accord_runtime', "ALTER USER accord_runtime IDENTIFIED BY 'x'", 'SYSTEM DROP DNS CACHE', 'KILL QUERY WHERE 1',
    ]) assert.equal((await runtimeQuery(sql)).ok, false, `runtime identity must not run: ${sql}`);
  });

  test('server-side limits cannot be loosened per query', async () => {
    assert.equal((await runtimeQuery('SELECT 1 SETTINGS readonly = 0')).ok, false);
    assert.equal((await runtimeQuery('SELECT * FROM accord_retention_view', { max_result_rows: '100000' })).ok, false);
    assert.equal((await runtimeQuery('SELECT record_id FROM accord_retention_view')).ok, false, 'max_result_rows = 1 caps row exfiltration');
  });

  test('parameter binding neutralises injection-shaped values', async () => {
    const result = await runtimeQuery('SELECT count() FROM accord_retention_view WHERE dataset_version = {v:String}', { param_v: "x' OR 1=1 --" });
    assert.equal(result.ok, true);
    assert.equal(result.body, '0');
  });

  test('the demo intent reproduces the README numbers exactly', async () => {
    const report = await realImpact().analyze(impactRequest());
    assert.equal(report.status, 'complete');
    assert.deepEqual(
      [report.observedSelectedTotal, report.observedSelectedInScope, report.intendedSelectedTotal, report.intendedSelectedInScope, report.prematurelySelectedRecords, report.prematurelySelectedAccounts],
      [17, 9, 10, 2, 7, 2],
    );
    assert.equal(report.evidence.length, 1, 'aggregate query evidence is attached');
    assert.ok(!JSON.stringify(report).includes(env['CLICKHOUSE_PASSWORD']!), 'the password never appears in a report');
  });

  test('a foreign or injection-shaped dataset version is refused before any query', async () => {
    for (const version of ['accord-demo-2026-01-01', "accord-demo-2026-09-12' OR '1'='1"]) {
      await assert.rejects(() => realImpact().analyze(impactRequest(version)), (error: unknown) => error instanceof AccordError && ['FORBIDDEN', 'INVALID_INPUT'].includes(error.public.code));
    }
    assert.throws(() => realImpact({ database: 'accord_demo; DROP TABLE records' }), (error: unknown) => error instanceof AccordError && error.public.code === 'INVALID_INPUT');
  });

  test('a wrong password or unreachable server yields an unavailable report with null counts, never zero', async () => {
    for (const port of [realImpact({ password: 'definitely-wrong' }), realImpact({ url: 'http://127.0.0.1:1' })]) {
      const report = await port.analyze(impactRequest());
      assert.equal(report.status, 'unavailable');
      assert.equal(report.prematurelySelectedRecords, null);
      assert.equal(report.observedSelectedTotal, null);
      assert.ok(report.error);
    }
  });

  test('performance: 20 concurrent analyses all complete with identical counts in < 20 s', async () => {
    const started = Date.now();
    const reports = await Promise.all(Array.from({ length: 20 }, () => realImpact().analyze(impactRequest())));
    assert.ok(Date.now() - started < 20_000);
    assert.deepEqual(new Set(reports.map((report) => `${report.status}:${report.prematurelySelectedRecords}:${report.prematurelySelectedAccounts}`)), new Set(['complete:7:2']));
  });
});
