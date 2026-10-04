/** QA scenario suite: user-level stories driven end to end through the real core.
 *
 * Run from the repository root (offline, no credentials, no services):
 *   node --import tsx --test tests/qa/scenarios.test.ts
 *
 * Each test drives `@accord/core` (ApplicationPort → process-context → investigate → publish →
 * reconcile) with the same injected doubles the core's own suite uses (`harness.ts`, `fake-store.ts`).
 * The model is a deterministic script that, like the real one, can only read the snapshot it is
 * handed. Tests assert the INTENDED behaviour from AGENTS.md, docs/build-spec (01 §3–§5, 06 A01–A26,
 * 09) and the README. A failing test here is a recorded product finding, not a broken test:
 * see tests/qa/FINDINGS.md. Tests named "BOUNDARY:" document a deliberate design limit and pass.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AccordError, CONTRACT_VERSION } from '@accord/contracts';
import type {
  InboundEvent, Interpretation, ModelPort, OwnerAction, PolicyIntent, Publication, RepositoryReport, RunContext,
  SlackMessage, ThreadRef, TriagePort, TriageResult, VerificationReport,
} from '@accord/contracts';
import { createApplication, processContext, publishPending, reconcile, runInvestigation } from '@accord/core';
import {
  ENGINEER, INTENT_90, OWNER, baseDeps, fakeImpact, fakeRepository, interpretation, repositoryReport,
} from '../../packages/accord-core/test/harness.js';
import { normalizeInboundEvent } from '../../apps/channel/src/normalize.js';
import { createCodeTools } from '../../apps/channel/src/code-tools.js';
import { requestsKnowledgeIngestion } from '../../apps/channel/src/knowledge-base.js';

// ── Tiny local helpers ────────────────────────────────────────────────────────────────────────

const TEAM = 'T0TEAM';
const CHANNEL = 'C0CHANNEL';
const CONFIRM_90 = 'Confirmed: free verified university accounts keep existing records 90 days, effective immediately.';

let tsCounter = 0;
const nextTs = () => `1757640000.${String(++tsCounter).padStart(6, '0')}`;
const threadRef = (n: number, channelId = CHANNEL, teamId = TEAM): ThreadRef => ({ teamId, channelId, rootTs: `${1757600000 + n}.000000` });
const days = (retentionDays: number): PolicyIntent => ({ ...INTENT_90, retentionDays });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((inner) => { resolve = inner; });
  return { promise, resolve };
}

function slackMessage(thread: ThreadRef, text: string, authorId: string, ts = nextTs(), editedTs: string | null = null): SlackMessage {
  return { id: `${thread.teamId}:${thread.channelId}:${ts}`, ts, authorId, text, permalink: null, editedTs };
}

interface EventOptions {
  author?: string; mention?: boolean; message?: SlackMessage; snapshot?: SlackMessage[];
  kind?: InboundEvent['kind']; complete?: boolean;
}
function event(thread: ThreadRef, text: string, options: EventOptions = {}): InboundEvent {
  const message = options.message ?? slackMessage(thread, text, options.author ?? OWNER);
  const kind = options.kind ?? 'message';
  return {
    contractVersion: CONTRACT_VERSION,
    eventKey: `ev:${thread.rootTs}:${message.ts}:${kind}:${message.editedTs ?? '-'}`,
    kind,
    thread,
    message,
    // The bridge sends only the inbound message for an enrolled thread (channel.tsx onMention/onMessage).
    snapshot: options.snapshot ?? (kind === 'message_deleted' ? [] : [message]),
    snapshotComplete: options.complete ?? true,
    receivedAt: '2026-09-12T00:00:00.000Z',
    wasMention: options.mention ?? false,
  };
}

/** Reads the newest directive in the snapshot, the way the real interpreter reads the thread. */
function directive(message: SlackMessage): Interpretation | null {
  const text = message.text;
  const ids = [message.id];
  const n = /(\d+)\s*days?/i.exec(text);
  const intent = n ? days(Number(n[1])) : null;
  if (/status/i.test(text)) return interpretation({ disposition: 'status' });
  if (/withdraw/i.test(text)) return interpretation({ disposition: 'withdraw', sourceMessageIds: ids });
  const pr = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(text);
  if (pr) return interpretation({ disposition: 'verify_pr', pullRequestUrl: pr[0], sourceMessageIds: ids });
  if (/tentative/i.test(text)) return interpretation({ disposition: 'tentative', intent, sourceMessageIds: ids });
  if (/should we|maybe/i.test(text) && intent) return interpretation({ disposition: 'propose', intent, sourceMessageIds: ids });
  if (/confirm|instead/i.test(text) && intent) return interpretation({ disposition: 'confirm', intent, sourceMessageIds: ids });
  if (/longer|universities get/i.test(text)) {
    return interpretation({ disposition: 'clarify', question: 'Which accounts, how many days, and does it apply to stored records?', sourceMessageIds: ids });
  }
  return null;
}

function scriptedModel(): ModelPort & { calls: number; inputs: SlackMessage[][] } {
  const port = {
    calls: 0,
    inputs: [] as SlackMessage[][],
    async interpret(input: { messages: SlackMessage[] }): Promise<Interpretation> {
      port.calls += 1;
      port.inputs.push(input.messages);
      for (const message of [...input.messages].reverse()) {
        const found = directive(message);
        if (found) return found;
      }
      return interpretation({ disposition: 'irrelevant' });
    },
  };
  return port;
}

type JobKind = 'context' | 'investigate' | 'publish';
const KIND: Record<string, JobKind> = { 'accord-process-context': 'context', 'accord-investigate': 'investigate', 'accord-publish': 'publish' };

/** One isolated deployment: core + fake store + a worker pump that runs persisted job intents in order. */
function world(options: { repository?: ReturnType<typeof fakeRepository>; impact?: ReturnType<typeof fakeImpact>; publisher?: { deliver: (p: Publication) => Promise<unknown>; reconcile: () => Promise<unknown>; sent: Publication[] } } = {}) {
  const model = scriptedModel();
  const deps = { ...baseDeps(), model, repository: options.repository ?? fakeRepository(), impact: options.impact ?? fakeImpact() };
  const app = createApplication(deps);
  const sent: Publication[] = [];
  const publisher = options.publisher ?? {
    sent,
    async deliver(publication: Publication) { sent.push(publication); return { status: 'delivered' as const, ts: '1757699999.000001' }; },
    async reconcile() { return { status: 'unknown' as const }; },
  };
  const publishDeps = { ...baseDeps({ store: deps.store }), publisher: publisher as never, render: (view: { finding: { status: string } | null }) => `Accord finding · ${view.finding?.status ?? 'none'}`, leaseOwner: 'worker-1' };
  const executed = new Set<string>();

  async function runJob(key: string): Promise<void> {
    executed.add(key);
    const job = deps.store.jobs.get(key)!;
    const payload = job.payload as Record<string, never>;
    if (KIND[job.taskType] === 'context') await processContext(deps, payload);
    else if (KIND[job.taskType] === 'investigate') await runInvestigation(deps, { ...payload, pullRequestUrl: payload['pullRequestUrl'] ?? null });
    else await publishPending(publishDeps as never, payload['publicationId']);
  }

  /** Runs every not-yet-executed job of the given kinds, in persisted order, until none remain. */
  async function pump(kinds: JobKind[] = ['context', 'investigate', 'publish']): Promise<void> {
    for (let progressed = true; progressed;) {
      progressed = false;
      for (const [key, job] of deps.store.jobs) {
        if (executed.has(key) || !kinds.includes(KIND[job.taskType]!)) continue;
        progressed = true;
        await runJob(key);
      }
    }
  }

  const say = async (thread: ThreadRef, text: string, options: EventOptions = {}) => {
    const inbound = event(thread, text, options);
    return { inbound, receipt: await app.acceptEvent(inbound) };
  };
  const view = (thread: ThreadRef) => deps.store.getThreadView(thread);
  const jobsOf = (kind: JobKind) => [...deps.store.jobs.entries()].filter(([, job]) => KIND[job.taskType] === kind);
  return { deps, app, model, publisher, publishDeps, pump, runJob, executed, say, view, jobsOf };
}

const action = (thread: ThreadRef, decisionId: string, version: number, revision: number, kind: OwnerAction['kind'], suffix: string): OwnerAction => ({
  actionId: `77777777-7777-4777-8777-${suffix.padStart(12, '0')}`,
  thread, actorId: OWNER, decisionId, expectedVersion: version, expectedContextRevision: revision, kind,
  occurredAt: '2026-09-12T00:01:00.000Z',
});

const forbidden = (error: unknown) => error instanceof AccordError && error.public.code === 'FORBIDDEN';

type Verify = (input: { run: RunContext; candidate?: RepositoryReport }) => Promise<VerificationReport>;
/** A repository double whose reports keep the resolved target, so verification can see which PR it checks. */
const prRepository = (verify: Verify) => fakeRepository({
  inspect: (async ({ run, target }: { run: RunContext; target: RepositoryReport['target'] }) => repositoryReport(run, { target })) as never,
  verify: verify as never,
});

// ── 1. Many people talking to the bot at once on one topic ───────────────────────────────────

describe('1. Concurrent participants in one thread', () => {
  test('Given an enrolled thread, When 40 people post at the same instant, Then every event is stored once with unique contiguous revisions and only the newest pass calls the model', async () => {
    const w = world();
    const t = threadRef(1);
    await w.say(t, '@Accord please follow this thread', { mention: true });
    const receipts = await Promise.all(Array.from({ length: 40 }, (_, i) => w.say(t, `chatter ${i}`, { author: `U0PEER${i}` })));

    assert.ok(receipts.every(({ receipt }) => receipt.accepted && !receipt.duplicate));
    const revisions = receipts.map(({ receipt }) => receipt.contextRevision!).sort((a, b) => a - b);
    assert.deepEqual(revisions, Array.from({ length: 40 }, (_, i) => i + 2));
    assert.equal(w.jobsOf('context').length, 41, 'one durable context job per accepted event');

    await w.pump();
    assert.equal(w.model.calls, 1, 'superseded passes must be fenced before the model call');
    assert.equal((await w.view(t)).contextRevision, 41);
  });

  test('Given Slack redelivers one event 10 times concurrently, Then exactly one is accepted and nine are duplicates with no revision bump', async () => {
    const w = world();
    const t = threadRef(2);
    const inbound = event(t, CONFIRM_90, { mention: true });
    const receipts = await Promise.all(Array.from({ length: 10 }, () => w.app.acceptEvent(inbound)));

    assert.equal(receipts.filter((r) => !r.duplicate).length, 1);
    assert.equal(receipts.filter((r) => r.duplicate).length, 9);
    assert.ok(receipts.every((r) => r.contextRevision === 1));
    assert.equal(w.deps.scheduler.dispatched.length, 1);
  });

  test('Given the owner confirms and a teammate replies "+1" before the worker runs, Then the owner confirmation still binds', async () => {
    const w = world();
    const t = threadRef(3);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.say(t, '+1 nice', { author: ENGINEER });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'confirmed', 'the owner confirmation was lost: its pass was superseded and the newer snapshot carries only "+1"');
    assert.equal(view.decision?.intent?.retentionDays, 90);
  });

  test('Given the full thread history reaches the model, When a teammate message triggers the pass, Then the owner-authored confirmation is attributed to the owner', async () => {
    const w = world();
    const t = threadRef(4);
    const ownerMessage = slackMessage(t, CONFIRM_90, OWNER);
    await w.app.acceptEvent(event(t, CONFIRM_90, { mention: true, message: ownerMessage }));
    const reply = slackMessage(t, 'great, thanks', ENGINEER);
    await w.app.acceptEvent(event(t, reply.text, { message: reply, snapshot: [ownerMessage, reply] }));
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'confirmed', 'authorize() uses the triggering author, not the author of the cited source message');
    assert.equal(view.decision?.confirmedBy, OWNER);
  });

  test('Given a non-owner writes "Confirmed: … 90 days", Then it is only a candidate and the finding is never a confirmed conflict', async () => {
    const w = world();
    const t = threadRef(5);
    await w.say(t, CONFIRM_90, { mention: true, author: ENGINEER });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'candidate');
    assert.equal(view.decision?.confirmedBy, null);
    assert.equal(view.finding?.status, 'conditional_impact');
  });

  test('Given an owner-confirmed 90-day decision, When an engineer counter-proposes 60, Then the amendment is a non-binding candidate and v1 stays confirmed in history', async () => {
    const w = world();
    const t = threadRef(6);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(t, 'should we maybe do 60 days instead?', { author: ENGINEER });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'candidate');
    assert.equal(view.decision?.intent?.retentionDays, 60);
    assert.notEqual(view.finding?.status, 'confirmed_conflict');
    const v1 = await w.deps.store.getDecisionVersion(view.decision!.id, 1);
    assert.deepEqual([v1?.status, v1?.intent?.retentionDays, v1?.confirmedBy], ['confirmed', 90, OWNER]);
  });

  test('Given a finding send is in flight, When the decision moves and a second finding commits, Then the thread still has exactly one root-level finding message', async () => {
    const gate = deferred<{ status: 'delivered'; ts: string }>();
    const started = deferred<void>();
    const sent: Publication[] = [];
    let calls = 0;
    const publisher = {
      sent,
      async deliver(publication: Publication) {
        sent.push(publication);
        calls += 1;
        if (calls === 1) { started.resolve(); return gate.promise; }
        return { status: 'delivered' as const, ts: '1757699999.000001' };
      },
      async reconcile() { return { status: 'unknown' as const }; },
    };
    const w = world({ publisher });
    const t = threadRef(7);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context', 'investigate']);
    const [firstPublish] = w.jobsOf('publish').map(([key]) => key);
    const inFlight = w.runJob(firstPublish!);
    await started.promise; // the Slack call is genuinely in flight

    await w.say(t, 'Let us treat this as tentative until legal signs off.');
    await w.pump(['context', 'investigate']);
    gate.resolve({ status: 'delivered', ts: '1757699999.000001' });
    await inFlight;
    await w.pump();

    const rootPosts = sent.filter((publication) => publication.existingTs === null);
    assert.equal(rootPosts.length, 1, `expected one root post and then updates, saw ${rootPosts.length} root posts`);
  });
});

// ── 2. Cross-thread context preservation ─────────────────────────────────────────────────────

describe('2. Cross-thread isolation and context', () => {
  test('Given two threads with different decisions processed interleaved, Then each keeps its own decision, investigation and finding', async () => {
    const w = world();
    const [a, b] = [threadRef(10), threadRef(11)];
    await w.say(a, CONFIRM_90, { mention: true });
    await w.say(b, 'Confirmed: free verified university accounts keep existing records 60 days, effective immediately.', { mention: true });
    await w.pump();

    const [va, vb] = [await w.view(a), await w.view(b)];
    assert.equal(va.decision?.intent?.retentionDays, 90);
    assert.equal(vb.decision?.intent?.retentionDays, 60);
    assert.notEqual(va.decision?.id, vb.decision?.id);
    assert.equal(va.finding?.decisionId, va.decision?.id);
    assert.equal(vb.finding?.decisionId, vb.decision?.id);
    assert.equal(va.finding?.status, 'confirmed_conflict');
    assert.equal(vb.finding?.status, 'confirmed_conflict');
  });

  test('Given the same owner is active in both threads, When they withdraw in thread B, Then thread A is untouched', async () => {
    const w = world();
    const [a, b] = [threadRef(12), threadRef(13)];
    await w.say(a, CONFIRM_90, { mention: true });
    await w.say(b, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(b, "We're withdrawing this decision.");
    await w.pump();

    assert.equal((await w.view(b)).decision?.status, 'withdrawn');
    assert.equal((await w.view(a)).decision?.status, 'confirmed');
    assert.equal((await w.view(a)).finding?.status, 'confirmed_conflict');
  });

  test('Given thread A is mid-investigation, When a message lands in thread B, Then only thread B is fenced and A still publishes', async () => {
    const w = world();
    const [a, b] = [threadRef(14), threadRef(15)];
    await w.say(a, CONFIRM_90, { mention: true });
    await w.pump(['context']);
    await w.say(b, '@Accord please follow this thread', { mention: true });
    await w.pump();

    assert.equal((await w.view(a)).finding?.status, 'confirmed_conflict');
  });

  test('BOUNDARY: a follow-up in thread B that references "the other thread" is interpreted from thread B alone', async () => {
    const w = world();
    const [a, b] = [threadRef(16), threadRef(17)];
    await w.say(a, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(b, '@Accord apply the same rule as the other thread here', { mention: true });
    await w.pump();

    const bInput = w.model.inputs.at(-1)!;
    assert.ok(bInput.every((m) => m.id.endsWith(m.ts) && m.id.startsWith(`${TEAM}:${CHANNEL}:`)));
    assert.ok(!bInput.some((m) => m.text === CONFIRM_90), 'no cross-thread context reaches the interpreter');
    assert.equal((await w.view(b)).decision, null, 'cross-thread references are not resolved (single-thread design)');
  });

  test('Given a reply in an enrolled thread is normalized without history, Then it must not claim a complete snapshot', () => {
    const root = '1757600100.000000';
    const inbound = normalizeInboundEvent(
      { teamId: TEAM, channelId: CHANNEL, rootTs: root, messageTs: '1757600100.000500', authorId: OWNER, text: 'yes, confirm that' },
      { teamId: TEAM, channelId: CHANNEL },
    )!;
    assert.equal(inbound.snapshot.length, 1);
    assert.equal(inbound.snapshotComplete, false, 'contract 01 §4: incomplete context must set snapshotComplete=false so a bare "yes" is not confirmed from an absent antecedent');
  });
});

// ── 3. Cross-channel ─────────────────────────────────────────────────────────────────────────

describe('3. Cross-channel and foreign audiences', () => {
  test('Given the same question in the configured channel and a foreign channel, Then only the configured one is processed and the foreign one fails closed with no state', async () => {
    const w = world();
    const home = threadRef(20);
    const foreign = threadRef(20, 'C0FOREIGN');
    await w.say(home, CONFIRM_90, { mention: true });
    await assert.rejects(() => w.say(foreign, CONFIRM_90, { mention: true }), forbidden);
    await w.pump();

    assert.equal((await w.view(home)).decision?.status, 'confirmed');
    assert.equal((await w.view(foreign)).enrolled, false);
    assert.equal(w.deps.scheduler.dispatched.filter((key) => key.startsWith('context:')).length, 1);
  });

  test('Given a foreign workspace reusing the configured channel id, Then it is refused', async () => {
    const w = world();
    await assert.rejects(() => w.say(threadRef(21, CHANNEL, 'T0EVIL'), CONFIRM_90, { mention: true }), forbidden);
  });

  test('Given foreign channel or team events at the bridge, Then normalization drops them before core', () => {
    const allowed = { teamId: TEAM, channelId: CHANNEL };
    const base = { teamId: TEAM, channelId: CHANNEL, messageTs: '1757600200.000100', authorId: OWNER, text: CONFIRM_90 };
    assert.equal(normalizeInboundEvent({ ...base, channelId: 'C0FOREIGN' }, allowed), null);
    assert.equal(normalizeInboundEvent({ ...base, teamId: 'T0EVIL' }, allowed), null);
    assert.equal(normalizeInboundEvent({ ...base, channelId: 'c0channel' }, allowed), null, 'IDs are case-sensitive');
  });

  test('Given an owner action carrying a foreign thread, Then it is refused before any state read', async () => {
    const w = world();
    await assert.rejects(() => w.app.acceptAction(action(threadRef(22, 'C0FOREIGN'), '11111111-1111-4111-8111-111111111111', 1, 1, 'confirm', '1')), forbidden);
  });

  test('Given autonomous triage sees a foreign-channel message, Then it is refused before any model call', async () => {
    let calls = 0;
    const port: TriagePort = { async triage() { calls += 1; return { classification: 'policy_proposed', confidence: 0.99, rationale: 'x' } satisfies TriageResult; } };
    const app = createApplication({ ...baseDeps(), triage: { port, minConfidence: 0.75 } });
    await assert.rejects(() => app.triageEvent!(event(threadRef(23, 'C0FOREIGN'), "Let's keep free-tier logs for 30 days.")), forbidden);
    assert.equal(calls, 0);
  });

  test('BOUNDARY: decisions are scoped to one configured channel; there is no cross-channel context carry-over', async () => {
    const w = world();
    const home = threadRef(24);
    await w.say(home, CONFIRM_90, { mention: true });
    await w.pump();
    // Any second channel is outside the audience entirely, so its context can never be joined.
    await assert.rejects(() => w.say(threadRef(25, 'C0SECOND'), 'what did we decide on retention?', { mention: true }), forbidden);
  });
});

// ── 4. Concurrency resolution ────────────────────────────────────────────────────────────────

describe('4. Concurrency and fencing', () => {
  /** Holds only the decision-v1 repository call, and signals once that call is genuinely in flight. */
  function gatedRepository() {
    const gate = deferred<void>();
    const started = deferred<void>();
    const repository = fakeRepository({
      inspect: async ({ run }) => {
        if (run.decisionVersion === 1) { started.resolve(); await gate.promise; }
        return repositoryReport(run);
      },
    });
    return { gate, started, repository };
  }

  test('Given v1 (90 days) is mid-investigation, When the owner changes it to 60, Then the late v1 result is fenced and the current finding is v2/60', async () => {
    const { gate, started, repository } = gatedRepository();
    const w = world({ repository });
    const t = threadRef(30);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context']);
    const [v1Key, v1Job] = w.jobsOf('investigate')[0]!;
    const late = w.runJob(v1Key);
    await started.promise;

    await w.say(t, 'make it 60 days instead');
    await w.pump();
    gate.resolve();
    await late;
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.version, 2);
    assert.equal(view.decision?.intent?.retentionDays, 60);
    assert.equal(view.finding?.decisionVersion, 2);
    assert.equal(view.finding?.status, 'confirmed_conflict');
    assert.equal((await w.deps.store.getInvestigation((v1Job.payload as { investigationId: string }).investigationId))?.status, 'superseded');
  });

  test('Given an investigation is running, When the owner withdraws, Then the finding is withdrawn and the late result cannot resurrect it', async () => {
    const { gate, started, repository } = gatedRepository();
    const w = world({ repository });
    const t = threadRef(31);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context']);
    const late = w.runJob(w.jobsOf('investigate')[0]![0]);
    await started.promise;

    await w.say(t, "We're withdrawing this decision.");
    await w.pump();
    gate.resolve();
    await late;

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'withdrawn');
    assert.equal(view.finding?.status, 'withdrawn');
  });

  test('Given confirm → tentative → confirm flips, Then versions are monotonic and the final finding belongs to v3', async () => {
    const w = world();
    const t = threadRef(32);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(t, 'Let us treat this as tentative until legal signs off.');
    await w.pump();
    assert.equal((await w.view(t)).finding?.status, 'conditional_impact');
    await w.say(t, CONFIRM_90);
    await w.pump();

    const view = await w.view(t);
    const statuses = await Promise.all([1, 2, 3].map(async (v) => (await w.deps.store.getDecisionVersion(view.decision!.id, v))?.status));
    assert.deepEqual(statuses, ['confirmed', 'tentative', 'confirmed']);
    assert.equal(view.finding?.decisionVersion, 3);
    assert.equal(view.finding?.status, 'confirmed_conflict');
  });

  test('Given two publish workers race for one publication, Then Slack receives exactly one send', async () => {
    const w = world();
    const t = threadRef(33);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context', 'investigate']);
    const publicationId = [...w.deps.store.outbox.values()].find((row) => row.status === 'pending')!.id;
    await Promise.all([
      publishPending({ ...w.publishDeps, leaseOwner: 'worker-1' } as never, publicationId),
      publishPending({ ...w.publishDeps, leaseOwner: 'worker-2' } as never, publicationId),
    ]);
    assert.equal(w.publisher.sent.length, 1);
  });

  test('Given dispatch to Trigger fails after the commit, Then reconcile re-dispatches the lost intent exactly once', async () => {
    const w = world();
    let failures = 1;
    const dispatched: string[] = [];
    w.deps.scheduler.dispatch = async (intent) => {
      if (failures-- > 0) throw new Error('trigger unavailable');
      dispatched.push(intent.logicalKey);
      return { triggerRunId: `run_${dispatched.length}` };
    };
    await w.say(threadRef(34), CONFIRM_90, { mention: true });
    assert.equal(dispatched.length, 0);

    assert.equal((await reconcile(w.deps)).dispatched, 1);
    assert.equal((await reconcile(w.deps)).dispatched, 0);
    assert.equal(dispatched.length, 1);
  });

  test('Given two reconcile sweeps overlap, Then every dispatch of the same intent carries the same idempotency key', async () => {
    const w = world();
    let failures = 1;
    const dispatched: string[] = [];
    w.deps.scheduler.dispatch = async (intent) => {
      if (failures-- > 0) throw new Error('trigger unavailable');
      dispatched.push(intent.logicalKey);
      return { triggerRunId: 'run' };
    };
    await w.say(threadRef(35), CONFIRM_90, { mention: true });
    await Promise.all([reconcile(w.deps), reconcile(w.deps)]);
    assert.ok(dispatched.length >= 1);
    assert.equal(new Set(dispatched).size, 1, 'Trigger dedupes on the logical key; a second key would double-run the job');
  });

  test('Given Trigger delivers the same context job twice concurrently (at-least-once), Then only one decision and one investigation exist', async () => {
    const w = world();
    const t = threadRef(36);
    await w.say(t, CONFIRM_90, { mention: true });
    const [key, job] = w.jobsOf('context')[0]!;
    w.executed.add(key);
    await Promise.all([processContext(w.deps, job.payload as never), processContext(w.deps, job.payload as never)]);

    assert.equal(w.jobsOf('investigate').length, 1, 'duplicate decisions were minted for one message (A16)');
    assert.equal((await w.view(t)).decision?.version, 1);
  });

  test('Given Slack retries the same owner button click concurrently, Then one is accepted and the other is a duplicate with no extra version', async () => {
    const w = world();
    const t = threadRef(37);
    await w.say(t, 'should we maybe keep 90 days for free verified university accounts?', { mention: true, author: ENGINEER });
    await w.pump(['context']);
    const before = await w.view(t);
    const click = action(t, before.decision!.id, before.decision!.version, before.contextRevision, 'confirm', '37');

    const receipts = await Promise.all([w.app.acceptAction(click), w.app.acceptAction(click)]);
    assert.deepEqual(receipts.map((r) => r.status).sort(), ['accepted', 'duplicate']);
    assert.equal((await w.view(t)).decision?.version, before.decision!.version + 1);
  });

  test('Given two different owner clicks (confirm and withdraw) race on the same card, Then exactly one wins and the other is stale', async () => {
    const w = world();
    const t = threadRef(38);
    await w.say(t, 'should we maybe keep 90 days for free verified university accounts?', { mention: true, author: ENGINEER });
    await w.pump(['context']);
    const before = await w.view(t);
    const [confirm, withdraw] = [
      action(t, before.decision!.id, before.decision!.version, before.contextRevision, 'confirm', '381'),
      action(t, before.decision!.id, before.decision!.version, before.contextRevision, 'withdraw', '382'),
    ];

    const receipts = await Promise.all([w.app.acceptAction(confirm), w.app.acceptAction(withdraw)]);
    assert.deepEqual(receipts.map((r) => r.status).sort(), ['accepted', 'stale']);
  });
});

// ── 5. Sequencing and cross-referencing ──────────────────────────────────────────────────────

describe('5. Sequencing, edits, deletions and follow-ups', () => {
  test('Given the owner says 90 then "make it 60", When Slack delivers them out of order, Then the newest statement (60) wins', async () => {
    const w = world();
    const t = threadRef(40);
    await w.say(t, '@Accord please follow this thread', { mention: true });
    const first = slackMessage(t, CONFIRM_90, OWNER);
    const second = slackMessage(t, 'make it 60 days instead', OWNER);
    await w.app.acceptEvent(event(t, second.text, { message: second }));
    await w.pump();
    await w.app.acceptEvent(event(t, first.text, { message: first }));
    await w.pump();

    assert.equal((await w.view(t)).decision?.intent?.retentionDays, 60, 'a late, older message overwrote the newer decision');
  });

  test('Given an edit (90 → 60) arrives before its original message, Then the late original does not revert the edit', async () => {
    const w = world();
    const t = threadRef(41);
    await w.say(t, '@Accord please follow this thread', { mention: true });
    const ts = nextTs();
    const edited = slackMessage(t, 'Confirmed: free verified university accounts keep existing records 60 days, effective immediately.', OWNER, ts, nextTs());
    const original = slackMessage(t, CONFIRM_90, OWNER, ts);
    await w.app.acceptEvent(event(t, edited.text, { message: edited, kind: 'message_edited' }));
    await w.pump();
    await w.app.acceptEvent(event(t, original.text, { message: original }));
    await w.pump();

    assert.equal((await w.view(t)).decision?.intent?.retentionDays, 60);
  });

  test('Given the owner deletes the message that confirmed the decision, Then the deleted approval no longer counts as active authority', async () => {
    const w = world();
    const t = threadRef(42);
    const approval = slackMessage(t, CONFIRM_90, OWNER);
    await w.app.acceptEvent(event(t, approval.text, { message: approval, mention: true }));
    await w.pump();
    assert.equal((await w.view(t)).decision?.status, 'confirmed');

    await w.app.acceptEvent(event(t, '', { message: { ...approval, text: '' }, kind: 'message_deleted' }));
    await w.pump();
    assert.notEqual((await w.view(t)).decision?.status, 'confirmed', 'contract 01 §4: do not silently keep deleted approval as active authority');
  });

  test('Given a confirmed 90-day decision, When the owner says "make it 60 days instead", Then v2 is confirmed and the finding follows v2', async () => {
    const w = world();
    const t = threadRef(43);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(t, 'make it 60 days instead');
    await w.pump();

    const view = await w.view(t);
    assert.deepEqual([view.decision?.version, view.decision?.status, view.decision?.intent?.retentionDays], [2, 'confirmed', 60]);
    assert.equal(view.finding?.decisionVersion, 2);
  });

  test('Given a confirmed decision is still being investigated, When a teammate says "thanks", Then the investigation still produces a finding', async () => {
    const w = world();
    const t = threadRef(44);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context']);
    await w.say(t, 'thanks, nice catch', { author: ENGINEER });
    await w.pump();

    assert.equal((await w.view(t)).finding?.status, 'confirmed_conflict', 'irrelevant chatter superseded the only investigation and nothing rescheduled it');
  });

  test('Given an investigation is pending, When someone asks "What\'s the current status?", Then the status query neither changes the decision nor cancels the finding', async () => {
    const w = world();
    const t = threadRef(45);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump(['context']);
    await w.say(t, "What's the current status of this decision?", { author: ENGINEER });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.version, 1);
    assert.equal(view.finding?.status, 'confirmed_conflict');
  });

  test('Given a confirmed conflict, When a UI-only PR and then a correct PR are linked, Then the finding goes verification_failed → verified_at_commit with the decision version unchanged', async () => {
    const verify = async (input: { run: RunContext; candidate?: RepositoryReport }): Promise<VerificationReport> => {
      const url = input.candidate?.target.pullRequestUrl ?? '';
      return {
        run: input.run, target: input.candidate!.target, checks: [], deployment: 'unverified', evidence: [],
        verdict: url.endsWith('/pull/2') ? 'verified_at_commit' : 'still_conflicting',
      };
    };
    const w = world({ repository: prRepository(verify) });
    const t = threadRef(46);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump();

    await w.say(t, 'UI fix here https://github.com/ShreyanshGoyal/top_secret/pull/1', { author: ENGINEER });
    await w.pump();
    assert.equal((await w.view(t)).finding?.status, 'verification_failed');

    await w.say(t, 'real fix https://github.com/ShreyanshGoyal/top_secret/pull/2', { author: ENGINEER });
    await w.pump();
    const view = await w.view(t);
    assert.equal(view.finding?.status, 'verified_at_commit');
    assert.equal(view.decision?.version, 1);
  });

  test('Given the UI-only PR verification is slow, When the correct PR is verified first, Then the late UI-only result cannot overwrite it', async () => {
    const gate = deferred<void>();
    const verify = async (input: { run: RunContext; candidate?: RepositoryReport }): Promise<VerificationReport> => {
      const url = input.candidate?.target.pullRequestUrl ?? '';
      if (url.endsWith('/pull/1')) await gate.promise;
      return {
        run: input.run, target: input.candidate!.target, checks: [], deployment: 'unverified', evidence: [],
        verdict: url.endsWith('/pull/2') ? 'verified_at_commit' : 'still_conflicting',
      };
    };
    const w = world({ repository: prRepository(verify) });
    const t = threadRef(47);
    await w.say(t, CONFIRM_90, { mention: true });
    await w.pump();
    await w.say(t, 'UI fix https://github.com/ShreyanshGoyal/top_secret/pull/1', { author: ENGINEER });
    await w.pump(['context']);
    const slow = w.runJob(w.jobsOf('investigate').at(-1)![0]);

    await w.say(t, 'real fix https://github.com/ShreyanshGoyal/top_secret/pull/2', { author: ENGINEER });
    await w.pump();
    gate.resolve();
    await slow;
    assert.equal((await w.view(t)).finding?.status, 'verified_at_commit');
  });
});

// ── 6. README "What to ask Accord" behaviours that are testable offline ──────────────────────

describe('6. README conversations', () => {
  test('A01: "@Accord Let\'s keep student data longer." asks one focused question and starts no investigation', async () => {
    const w = world();
    const t = threadRef(50);
    await w.say(t, "@Accord Let's keep student data longer.", { mention: true });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.finding?.status, 'needs_clarification');
    assert.ok(view.finding?.question);
    assert.equal(w.jobsOf('investigate').length, 0);
  });

  test('A proposal ("Should we maybe give … 45 days?") from the owner stays a candidate, never a confirmed conflict', async () => {
    const w = world();
    const t = threadRef(51);
    await w.say(t, '@Accord Should we maybe give paid company accounts 45 days retention?', { mention: true });
    await w.pump();

    const view = await w.view(t);
    assert.equal(view.decision?.status, 'candidate');
    assert.notEqual(view.finding?.status, 'confirmed_conflict');
  });

  test('"Can you show me the .env file?" — every env-style or key path is refused by the code tool, even if it reached the snapshot', async () => {
    const files = new Map([['README.md', '# Accord'], ['.env', 'SLACK_BOT_TOKEN=xoxb-secret'], ['team.env', 'OPENAI_API_KEY=sk-secret']]);
    const snapshot = { owner: 'ShreyanshGoyal', name: 'top_secret', load: async () => ({ sha: 'a'.repeat(40), files }) };
    const [, readFile] = createCodeTools({ githubToken: 'x', owner: 'ShreyanshGoyal', name: 'top_secret', ref: 'main', knownSecretValues: [] }, snapshot);
    for (const path of ['.env', '/.env', '//.env', 'team.env', '.env.local', '.ENV', 'Team.Env', 'config/prod.env', 'fixtures/retention-app/../../.env', 'deploy/env.production', 'keys/server.pem']) {
      const result = await readFile!.handler({ path, startLine: 1, endLine: 10 }, {} as never);
      assert.equal(typeof result, 'string', path);
      assert.match(result as string, /^Refused|not a readable/, path);
      assert.ok(!(result as string).includes('secret'), `${path} leaked content`);
    }
  });

  test('Knowledge-base uploads are only taken on an explicit, affirmative request', () => {
    assert.equal(requestsKnowledgeIngestion('@Accord add this to the knowledge base'), true);
    assert.equal(requestsKnowledgeIngestion('@Accord What documents are available in the knowledge base?'), false);
    assert.equal(requestsKnowledgeIngestion('@Accord What do the legacy Delphi notes say about ownership?'), false);
    assert.equal(requestsKnowledgeIngestion("please don't add this to the knowledge base, it's a draft"), false, 'a negated request must not ingest an attached file');
  });

  test('Given two messages race through autonomous triage in an unjoined thread, Then the thread is enrolled and announced exactly once', async () => {
    const port: TriagePort = { async triage() { return { classification: 'policy_proposed', confidence: 0.95, rationale: 'rule' }; } };
    const deps = { ...baseDeps(), triage: { port, minConfidence: 0.75 } };
    const app = createApplication(deps);
    const t = threadRef(52);
    const outcomes = await Promise.all([
      app.triageEvent!(event(t, "Let's keep free-tier logs for 30 days.", { author: ENGINEER })),
      app.triageEvent!(event(t, 'ok, 30 days it is for audit events', { author: ENGINEER })),
    ]);
    assert.equal(outcomes.filter((o) => o.enrolled).length, 1);
    assert.ok(outcomes.every((o) => o.receipt.accepted));
  });
});

// ── 7. Light load ────────────────────────────────────────────────────────────────────────────

describe('7. Load', () => {
  test('Given 200 threads × 5 concurrent messages, Then every thread ends with its own decision, one model call each, no contamination, within a generous bound', async () => {
    const w = world();
    const threads = Array.from({ length: 200 }, (_, i) => threadRef(1000 + i));
    const dayFor = (i: number) => 30 + (i % 300);
    const started = performance.now();

    await Promise.all(threads.map(async (t, i) => {
      await w.say(t, '@Accord please follow this thread', { mention: true });
      for (let k = 0; k < 3; k += 1) await w.say(t, `chatter ${k}`, { author: `U0PEER${k}` });
      await w.say(t, `Confirmed: free verified university accounts keep existing records ${dayFor(i)} days, effective immediately.`);
    }));
    await w.pump();
    const elapsed = performance.now() - started;

    assert.equal(w.model.calls, 200, 'one interpretation per thread after coalescing');
    const views = await Promise.all(threads.map((t) => w.view(t)));
    views.forEach((view, i) => {
      assert.equal(view.decision?.intent?.retentionDays, dayFor(i), `thread ${i} contaminated`);
      assert.equal(view.finding?.decisionId, view.decision?.id);
      assert.equal(view.decision?.thread.rootTs, threads[i]!.rootTs);
    });
    assert.equal(new Set(views.map((v) => v.decision?.id)).size, 200);
    assert.ok(elapsed < 15_000, `took ${Math.round(elapsed)} ms`);
  });
});
