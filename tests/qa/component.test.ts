/** QA component suite: adversarial, boundary and invariant tests per package, offline and deterministic.
 * Run from the repo root:  node --import tsx --test tests/qa/component.test.ts
 * A failing test here is a product finding (see tests/qa/FINDINGS.md), not a broken test. Do not
 * relax an assertion to make it pass; fix the product or record the gap.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import {
  AccordError, CONTRACT_VERSION, InboundEventSchema, IsoTimeSchema, LIMITS, PolicyIntentSchema, RetentionDaysSchema,
  canonicalJson, compareSlackTs, isEligibleForCleanup, policyIntentHash, publicError, validate,
} from '@accord/contracts';
import type { ImpactRequest, PolicyIntent, ProviderDependencies, Publication, ThreadView } from '@accord/contracts';
import { assertAllowedPath, createPrivacyPort, createSafeLogger, sanitizeText } from '@accord/privacy';
import { authorize, isAllowedPullRequestUrl, isMaterialChange, mayProposeRetentionPolicy } from '@accord/core';
import { createImpactPort } from '@accord/data-impact';
import { GitHubAdapter, createRepositoryPort, isPathBlocked, verifyAgainstTrustedProfile } from '@accord/repo-investigator';
import { createPublisherPort, escapeSlackText, reconcilePublication, renderFinding } from '@accord/slack-delivery';
import { dryRunCleanup, parseRetentionPolicy } from '@accord/retention-fixture';
import { compileImpactQuery } from '../../packages/data-impact/src/compiler.js';
import { exampleInboundEvent, exampleThreadView, examplePublication } from '../../packages/accord-contracts/src/examples.js';
import { ENGINEER, INTENT_90, OWNER, REPOSITORY, interpretation } from '../../packages/accord-core/test/harness.js';
import { LocalScenarioGitHubClient } from '../../packages/repo-investigator/test/mock-github.js';
import { normalizeInboundEvent } from '../../apps/channel/src/normalize.js';
import { createCodeTools, isReadable, redact } from '../../apps/channel/src/code-tools.js';
import { chunkKnowledgeText, requestsKnowledgeIngestion } from '../../apps/channel/src/knowledge-base.js';

const clone = <T>(value: T): T => structuredClone(value);
const rejects = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) => assert.equal(schema.safeParse(value).success, false);
const timed = (fn: () => void): number => { const start = performance.now(); fn(); return performance.now() - start; };

// Credential-shaped fixtures are assembled at runtime so this file never contains a scannable secret.
const fake = {
  xoxb: ['xoxb', '1234567890', '1234567890123', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-'),
  xapp: ['xapp', '1', 'A0123456789', '1234567890123', 'abcdef0123456789abcdef'].join('-'),
  ghp: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
  pat: 'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH',
  openai: 'sk-' + 'proj-' + 'Abcdefghijklmnopqrstuvwxyz012345',
  akia: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  awsSecret: 'aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFjY29yZCJ9', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.'),
  pem: ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ', '-----END OPENSSH PRIVATE KEY-----'].join('\n'),
  dbUrl: 'postgres://accord_admin:' + 'hunter2-super-secret' + '@db.internal:5432/accord',
  webhook: 'https://hooks.slack.com/services/' + 'T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX',
  bearer: 'Authorization: Bearer ' + 'abcDEF123ghiJKL456mnoPQR789stu',
};
const secretPart: Record<keyof typeof fake, string> = {
  xoxb: 'AbCdEfGhIjKlMnOpQrStUvWx', xapp: 'abcdef0123456789abcdef', ghp: 'A1b2C3d4E5f6G7h8I9j0', pat: 'abcdefghijklmnopqrstuvwxyz0123456789',
  openai: 'Abcdefghijklmnopqrstuvwxyz012345', akia: 'ABCDEFGHIJKLMNOP', awsSecret: 'wJalrXUtnFEMI/K7MDENG', jwt: 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV',
  pem: 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ', dbUrl: 'hunter2-super-secret', webhook: 'XXXXXXXXXXXXXXXXXXXXXXXX', bearer: 'abcDEF123ghiJKL456mnoPQR789stu',
};

// ─── @accord/contracts ──────────────────────────────────────────────────────────────────────────
describe('contracts: strict boundary schemas', () => {
  const nested: [string, (e: any) => void][] = [
    ['thread', (e) => { e.thread.extra = 1; }],
    ['message', (e) => { e.message.extra = 1; }],
    ['snapshot[0]', (e) => { e.snapshot[0].extra = 1; }],
  ];
  for (const [where, mutate] of nested) {
    test(`unknown key nested in ${where} is rejected`, () => { const e = clone(exampleInboundEvent) as any; mutate(e); rejects(InboundEventSchema, e); });
  }

  test('unknown key nested in intent.scope is rejected', () => rejects(PolicyIntentSchema, { ...INTENT_90, scope: { ...INTENT_90.scope, tier: ['gold'] } }));

  test('a different contract version is rejected', () => {
    for (const version of ['1.1', '2.0', '', '1']) rejects(InboundEventSchema, { ...exampleInboundEvent, contractVersion: version });
    assert.equal(CONTRACT_VERSION, '1.0');
  });

  test('a required nullable field cannot be omitted or undefined', () => {
    const { permalink: _omit, ...without } = clone(exampleInboundEvent.message);
    rejects(InboundEventSchema, { ...exampleInboundEvent, message: without });
    rejects(InboundEventSchema, { ...exampleInboundEvent, message: { ...exampleInboundEvent.message, permalink: undefined } });
  });

  test('retention days accept exactly [1, 3650] integers', () => {
    for (const ok of [1, 30, 3650]) assert.equal(RetentionDaysSchema.safeParse(ok).success, true, String(ok));
    for (const bad of [0, -1, 3651, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '90', null]) rejects(RetentionDaysSchema, bad);
  });

  test('snapshot bounds: 50 messages and 30,000 total characters, inclusive', () => {
    const msg = exampleInboundEvent.message;
    const many = (n: number, len: number) => Array.from({ length: n }, (_, i) => ({ ...msg, id: `m${i}`, ts: `1757635200.${String(i).padStart(6, '0')}`, text: 'a'.repeat(len) }));
    assert.equal(InboundEventSchema.safeParse({ ...exampleInboundEvent, snapshot: many(50, 600) }).success, true);
    rejects(InboundEventSchema, { ...exampleInboundEvent, snapshot: many(51, 1) });
    rejects(InboundEventSchema, { ...exampleInboundEvent, snapshot: many(2, 15_001) });
  });

  test('ISO time is strict UTC with milliseconds and a real calendar date', () => {
    assert.equal(IsoTimeSchema.safeParse('2026-09-12T00:00:00.000Z').success, true);
    for (const bad of ['2026-09-12T00:00:00Z', '2026-09-12T00:00:00.000+08:00', '2026-09-12 00:00:00.000Z', '2026-13-01T00:00:00.000Z']) {
      rejects(IsoTimeSchema, bad);
    }
  });

  test('an impossible calendar date (Feb 30) is rejected rather than rolled over to March', () => rejects(IsoTimeSchema, '2026-02-30T00:00:00.000Z'));

  test('validation errors never echo the rejected value', () => {
    const leaked = fake.ghp;
    assert.throws(() => validate(PolicyIntentSchema, { ...INTENT_90, retentionDays: leaked }, 'intent'), (error: unknown) => {
      assert.ok(error instanceof AccordError);
      assert.equal(error.message.includes(leaked), false);
      return true;
    });
  });

  test('public errors are bounded and only transient codes are retryable', () => {
    assert.equal(publicError('INVALID_INPUT', 'x'.repeat(5_000)).message.length, LIMITS.errorMessage);
    for (const code of ['TIMEOUT', 'RATE_LIMIT', 'PROVIDER_ERROR', 'DELIVERY_UNCERTAIN'] as const) assert.equal(publicError(code, 'm').retryable, true);
    for (const code of ['AUTH', 'FORBIDDEN', 'INVALID_INPUT'] as const) assert.equal(publicError(code, 'm').retryable, false);
  });
});

describe('contracts: canonical serialization and hashing', () => {
  test('canonical JSON is independent of key insertion order at every depth', () => {
    const a = { b: 1, a: { d: [3, { y: 1, x: 2 }], c: 'é' } };
    const b = { a: { c: 'é', d: [3, { x: 2, y: 1 }] }, b: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
  });

  test('canonical JSON refuses values JSON would silently drop or corrupt', () => {
    for (const bad of [{ a: undefined }, { a: [Number.NaN] }, { a: { b: Number.POSITIVE_INFINITY } }, undefined]) assert.throws(() => canonicalJson(bad));
  });

  test('policy hash is invariant to scope ordering and sensitive to every binding field', () => {
    const permuted: PolicyIntent = { ...INTENT_90, scope: { plans: ['paid', 'free'], organizationTypes: ['personal', 'university'], universityVerified: [true, false] } };
    const sorted: PolicyIntent = { ...INTENT_90, scope: { plans: ['free', 'paid'], organizationTypes: ['university', 'personal'], universityVerified: [false, true] } };
    assert.equal(policyIntentHash(permuted), policyIntentHash(sorted));
    assert.notEqual(policyIntentHash(INTENT_90), policyIntentHash({ ...INTENT_90, retentionDays: 91 }));
    assert.notEqual(policyIntentHash(INTENT_90), policyIntentHash({ ...INTENT_90, scope: { ...INTENT_90.scope, universityVerified: [false] } }));
  });

  test('Slack timestamps compare as decimals, never as floats, and antisymmetrically', () => {
    assert.equal(compareSlackTs('1757635200.9', '1757635200.10'), 1);
    assert.equal(compareSlackTs('0001.5', '1.500000'), 0);
    const values = ['1.0', '1.000001', '1.1', '2.0', '10.0', '9.999999', '0.0'];
    for (const x of values) for (const y of values) assert.equal(Math.sign(compareSlackTs(x, y)) + Math.sign(compareSlackTs(y, x)), 0, `${x} vs ${y}`);
    for (const bad of ['1e3', '-1.0', ' 1.0', '1.0 ', '1.1234567', '.5', '1.']) assert.throws(() => compareSlackTs(bad, '1.0'), bad);
  });

  test('cleanup eligibility retains the exact cutoff and selects one millisecond older', () => {
    const asOf = '2026-09-12T00:00:00.000Z';
    assert.equal(isEligibleForCleanup('2026-06-14T00:00:00.000Z', asOf, 90), false);
    assert.equal(isEligibleForCleanup('2026-06-13T23:59:59.999Z', asOf, 90), true);
    assert.throws(() => isEligibleForCleanup(asOf, asOf, 1.5));
    assert.throws(() => isEligibleForCleanup('not-a-date', asOf, 1));
  });
});

// ─── @accord/privacy ────────────────────────────────────────────────────────────────────────────
describe('privacy: redaction', () => {
  for (const [name, value] of Object.entries(fake) as [keyof typeof fake, string][]) {
    test(`redacts ${name} in plain, JSON and markdown contexts`, () => {
      for (const wrapped of [value, JSON.stringify({ token: value }), `\`\`\`\n${value}\n\`\`\``, `see: ${value}.`]) {
        const out = sanitizeText(wrapped, []);
        assert.equal(out.includes(secretPart[name]), false, `${name} survived in: ${out.slice(0, 120)}`);
      }
    });
  }

  test('a configured secret is redacted even when URL-encoded inside a connection string', () => {
    const known = 'p@ss/word+1secret';
    assert.equal(sanitizeText(`redis://u:${encodeURIComponent(known)}@cache:6379`, [known]).includes(encodeURIComponent(known)), false);
  });

  test('redaction preserves line count, is idempotent and never leaves a partial credential', () => {
    const source = Object.values(fake).join('\nline\n');
    const once1 = sanitizeText(source, []);
    assert.equal(once1.split('\n').length, source.split('\n').length);
    assert.equal(sanitizeText(once1, []), once1);
  });

  test('a configured secret is redacted wherever it occurs, longest first', () => {
    const out = sanitizeText('a=abc123-secret-value-long; b=abc123-secret', ['abc123-secret', 'abc123-secret-value-long']);
    assert.equal(out.includes('abc123'), false);
    assert.equal(out.includes('value-long'), false);
  });

  test('redaction of adversarial private-key headers stays fast (no catastrophic backtracking)', () => {
    const hostile = '-----BEGIN PRIVATE KEY-----\n'.repeat(5_000);
    assert.ok(timed(() => sanitizeText(hostile, [])) < 2_000, 'sanitizeText took longer than 2s on 140 KB of unterminated key headers');
  });

  test('1 MB of ordinary text is sanitized well under a second', () => {
    const text = 'const retentionDays = 90; // cleanup policy\n'.repeat(24_000);
    assert.ok(timed(() => sanitizeText(text, ['configured-secret-value'])) < 1_000);
  });
});

describe('privacy: repository path guard', () => {
  const blocked = [
    '.env', 'fixtures/.env', '.env.local', 'prod.env', 'config/team.env', '.ENV', 'Config/.Env.Local',
    'id_rsa', 'ID_RSA', '.ssh/id_ed25519', 'keys/server.PEM', 'certs/client.p12', '../outside', 'a/../../b',
    '..\\..\\.env', 'a\\.ssh\\id_rsa', '%2e%2e/%2e%2e/.env', 'fixtures/%2e%2e/.env', '.git/config', 'credentials/x.json', '', '/',
  ];
  for (const path of blocked) test(`refuses ${JSON.stringify(path)}`, () => assert.throws(() => assertAllowedPath(path), AccordError));

  for (const path of ['fixtures/retention-app/src/cleanup.ts', 'docs/environment.md', 'src/envelope.ts', 'fixtures/retention-app/generated/retention-policy.json']) {
    test(`allows ordinary path ${path}`, () => assert.doesNotThrow(() => assertAllowedPath(path)));
  }
});

describe('privacy: audience and safe logger', () => {
  const config = { teamId: 'T1', channelId: 'C1', repository: { owner: 'ShreyanshGoyal', name: 'top_secret' }, datasetVersion: 'accord-demo-2026-09-12', knownSecretValues: [] as string[] };
  const ok = { thread: { teamId: 'T1', channelId: 'C1', rootTs: '1.0' }, repository: config.repository, datasetVersion: config.datasetVersion };
  const mismatches: [string, any][] = [
    ['team', { ...ok, thread: { ...ok.thread, teamId: 'T2' } }],
    ['channel', { ...ok, thread: { ...ok.thread, channelId: 'C2' } }],
    ['channel with trailing space', { ...ok, thread: { ...ok.thread, channelId: 'C1 ' } }],
    ['repo owner', { ...ok, repository: { owner: 'attacker', name: 'top_secret' } }],
    ['repo name', { ...ok, repository: { owner: 'ShreyanshGoyal', name: 'top_secret-fork' } }],
    ['dataset', { ...ok, datasetVersion: 'accord-prod' }],
  ];
  for (const [what, input] of mismatches) test(`audience fails closed on ${what} mismatch`, () => assert.throws(() => createPrivacyPort(config).assertAudience(input), AccordError));

  test('an incomplete privacy configuration is refused at construction', () => {
    for (const key of ['teamId', 'channelId', 'datasetVersion'] as const) assert.throws(() => createPrivacyPort({ ...config, [key]: '' }), AccordError);
  });

  test('safe logger never emits credential-shaped values, even in allow-listed fields or event names', () => {
    const lines: string[] = [];
    const logger = createSafeLogger({ component: 'qa', sink: { write(entry) { lines.push(JSON.stringify(entry)); } } });
    logger.info('ok.event', { teamId: fake.xoxb, eventKey: fake.akia, threadId: fake.ghp });
    logger.error(fake.ghp, { code: 'AUTH' });
    const all = lines.join('\n');
    for (const leaked of [secretPart.xoxb, secretPart.akia, secretPart.ghp]) assert.equal(all.includes(leaked), false, `logger emitted ${leaked}`);
  });
});

// ─── @accord/core: triage prefilter and authorization ───────────────────────────────────────────
describe('core: triage prefilter', () => {
  const decisions = [
    "Let's keep free-tier logs for 30 days.",
    'Agreed: purge inactive accounts after a year.',
    '🎓 free uni accounts → 90d retention, effective now 🗑️',
    'RETENTION FOR FREE UNIVERSITY ACCOUNTS IS NOW 90 DAYS',
    'From now on, hold onto university data for three months.',
    'When a free account record hits 90 days, wipe it.',
    '<@U0BOT> what we agreed: purge free records after 60 days',
    'How about we delete free records after 45 days? Decided.',
  ];
  for (const text of decisions) test(`recalls a retention decision: ${JSON.stringify(text)}`, () => assert.equal(mayProposeRetentionPolicy(text), true));

  for (const text of ['lol', 'ship it', 'see you at 5', 'Happy birthday!! 🎉', 'merged #123, thanks', 'Where is the retention job implemented?']) {
    test(`drops chatter or a pure question: ${JSON.stringify(text)}`, () => assert.equal(mayProposeRetentionPolicy(text), false));
  }

  test('length boundaries: below 8 and above 4,000 characters are dropped, padding is trimmed', () => {
    assert.equal(mayProposeRetentionPolicy('ttl 30d'), false);
    assert.equal(mayProposeRetentionPolicy('ttl 30d!'), true);
    assert.equal(mayProposeRetentionPolicy(`   ttl 30d   `), false);
    const body = 'keep logs for 30 days ';
    assert.equal(mayProposeRetentionPolicy(body.padEnd(4_000, 'x')), true);
    assert.equal(mayProposeRetentionPolicy(body.padEnd(4_001, 'x')), false);
  });

  test('10,000 mixed messages are classified in under one second', () => {
    const corpus = Array.from({ length: 10_000 }, (_, i) => (i % 3 === 0 ? `retain records for ${i} days` : `standup note ${i} ${'blah '.repeat(i % 50)}`));
    assert.ok(timed(() => { for (const m of corpus) mayProposeRetentionPolicy(m); }) < 1_000);
  });

  test('pathological 4,000-digit messages do not cause quadratic regex time', () => {
    const hostile = Array.from({ length: 200 }, () => '9'.repeat(3_999) + 'x');
    assert.ok(timed(() => { for (const m of hostile) mayProposeRetentionPolicy(m); }) < 2_000);
  });
});

describe('core: authorization', () => {
  const base = { ownerId: OWNER, current: null, snapshotComplete: true };
  for (const disposition of ['confirm', 'tentative', 'withdraw'] as const) {
    for (const actorId of [ENGINEER, OWNER.toLowerCase(), `${OWNER} `, `${OWNER}​`, 'U0BOT', '']) {
      test(`${disposition} by spoofed actor ${JSON.stringify(actorId)} is downgraded to a candidate`, () => {
        const outcome = authorize({ ...base, actorId, interpretation: interpretation({ disposition, intent: INTENT_90 }) });
        assert.equal(outcome.kind, 'decision');
        assert.equal(outcome.kind === 'decision' && outcome.status, 'candidate');
      });
    }
  }

  test('an unconfigured (empty) owner can never be matched by an empty actor id', () => {
    const outcome = authorize({ ownerId: '', actorId: '', current: null, snapshotComplete: true, interpretation: interpretation({ disposition: 'confirm', intent: INTENT_90 }) });
    assert.notEqual(outcome.kind === 'decision' ? outcome.status : outcome.kind, 'confirmed');
  });

  const goodPr = `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/pull/12`;
  test('the configured repository PR link is accepted', () => assert.equal(isAllowedPullRequestUrl(goodPr, REPOSITORY), true));
  for (const bad of [
    goodPr.replace('https', 'http'), goodPr.replace('github.com', 'github.com.evil.io'), goodPr.replace('github.com', 'gist.github.com'),
    goodPr.replace('/pull/12', '/pull/12abc'), goodPr.replace('/pull/12', '/pull/-1'), goodPr.replace('/pull/', '/issues/'),
    goodPr.replace('https://', 'https://user:token@'), 'javascript:alert(1)//github.com/x/y/pull/1', '',
  ]) test(`PR link is rejected: ${bad}`, () => assert.equal(isAllowedPullRequestUrl(bad, REPOSITORY), false));

  test('re-stating the same intent with a permuted scope is not a material change', () => {
    const current = { id: '11111111-1111-4111-8111-111111111111', status: 'confirmed', intentHash: policyIntentHash(INTENT_90) } as any;
    assert.equal(isMaterialChange(current, 'confirmed', { ...INTENT_90, scope: { ...INTENT_90.scope } }), false);
    assert.equal(isMaterialChange(current, 'confirmed', { ...INTENT_90, retentionDays: 60 }), true);
    assert.equal(isMaterialChange(current, 'tentative', INTENT_90), true);
  });
});

// ─── @accord/data-impact ────────────────────────────────────────────────────────────────────────
describe('data-impact: query compilation and failure semantics', () => {
  const run = { investigationId: '22222222-2222-4222-8222-222222222222', decisionId: '11111111-1111-4111-8111-111111111111', decisionVersion: 1, contextRevision: 1, datasetVersion: 'accord-demo-2026-09-12', asOf: '2026-09-12T00:00:00.000Z', mode: 'baseline' as const };
  const projection = { schemaVersion: 1 as const, defaultDays: 30, rules: [] };
  const request: ImpactRequest = { run, intent: INTENT_90, observedProjection: projection, baselineProjection: projection, repositoryEvidenceIds: ['code:policy'] };
  const fields = ['eligible_accounts', 'eligible_records', 'observed_selected_in_scope', 'intended_selected_in_scope', 'prematurely_selected_records', 'prematurely_selected_accounts', 'over_retained_records', 'out_of_scope_changed_records', 'observed_selected_total', 'intended_selected_total'];
  const goodRow = Object.fromEntries(fields.map((f) => [f, '1']));
  const logs: string[] = [];
  const deps: ProviderDependencies = {
    clock: { now: () => '2026-09-12T00:00:20.000Z' },
    privacy: { sanitize: (t) => t, assertAudience: () => undefined, assertAllowedPath: () => undefined },
    logger: { info: (e, f) => { logs.push(e + JSON.stringify(f)); }, error: (e, f) => { logs.push(e + JSON.stringify(f)); } },
  };
  const PASSWORD = 'qa-runtime-password-should-never-leak';
  async function withServer(handler: (body: string, n: number) => { status: number; body: string }, action: (url: string) => Promise<void>): Promise<number> {
    let calls = 0;
    const server = createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { calls += 1; const r = handler(body, calls); res.statusCode = r.status; res.end(r.body); }); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address() as { port: number };
    try { await action(`http://127.0.0.1:${address.port}`); } finally { server.close(); await once(server, 'close'); }
    return calls;
  }
  const port = (url: string) => createImpactPort({ url, database: 'accord_demo', username: 'runtime', password: PASSWORD, allowedDatasetVersion: run.datasetVersion }, deps);

  test('compiled SQL contains no request values: every value is a typed parameter', () => {
    const { sql, parameters } = compileImpactQuery(request);
    for (const literal of ["'free'", 'accord-demo', '90', '2026-09-12']) assert.equal(sql.includes(literal), false, `literal ${literal} inlined in SQL`);
    assert.equal(parameters.intent_days, 90);
    assert.match(sql, /FROM accord_retention_view/);
    assert.doesNotMatch(sql, /\b(INSERT|ALTER|DROP|DELETE|TRUNCATE|GRANT)\b/i);
  });

  for (const [what, mutate] of [
    ['scope value', (r: any) => { r.intent.scope.plans = ["free') OR 1=1 --"]; }],
    ['dataset version', (r: any) => { r.run.datasetVersion = "x' OR '1'='1"; }],
    ['retention days', (r: any) => { r.intent.retentionDays = '90; DROP TABLE records'; }],
    ['rule id', (r: any) => { r.observedProjection.rules = [{ id: "r'); DROP TABLE x;--", scope: INTENT_90.scope, days: 90 }]; }],
  ] as const) {
    test(`injection-shaped ${what} is rejected before any SQL is produced`, () => {
      const bad = clone(request) as any; mutate(bad);
      assert.throws(() => compileImpactQuery(bad), AccordError);
    });
  }

  test('a projection with 12 rules compiles; 13 is refused', () => {
    const rule = (i: number) => ({ id: `r${i}`, scope: INTENT_90.scope, days: 30 + i });
    assert.doesNotThrow(() => compileImpactQuery({ ...request, observedProjection: { ...projection, rules: Array.from({ length: 12 }, (_, i) => rule(i)) } }));
    assert.throws(() => compileImpactQuery({ ...request, observedProjection: { ...projection, rules: Array.from({ length: 13 }, (_, i) => rule(i)) } }));
  });

  for (const [what, row] of [
    ['negative count', { ...goodRow, eligible_records: '-1' }],
    ['fractional count', { ...goodRow, eligible_records: '1.5' }],
    ['scientific notation', { ...goodRow, eligible_records: '1e3' }],
    ['unsafe integer', { ...goodRow, eligible_records: '9007199254740993' }],
    ['missing field', Object.fromEntries(Object.entries(goodRow).slice(1))],
  ] as const) {
    test(`a malformed aggregate (${what}) becomes unavailable with every count null, never zero`, async () => {
      await withServer(() => ({ status: 200, body: `${JSON.stringify(row)}\n` }), async (url) => {
        const report = await port(url).analyze(request);
        assert.equal(report.status, 'unavailable');
        for (const key of ['eligibleAccounts', 'eligibleRecords', 'prematurelySelectedRecords', 'prematurelySelectedAccounts', 'observedSelectedTotal'] as const) assert.equal(report[key], null, key);
      });
    });
  }

  test('a persistent rate limit retries exactly once, then reports unknown counts', async () => {
    const calls = await withServer(() => ({ status: 429, body: 'slow down' }), async (url) => {
      const report = await port(url).analyze(request);
      assert.equal(report.status, 'unavailable');
      assert.equal(report.error?.code, 'RATE_LIMIT');
      assert.equal(report.prematurelySelectedRecords, null);
    });
    assert.equal(calls, 2);
  });

  test('an empty or non-JSON 200 response is unavailable, not complete', async () => {
    for (const body of ['', 'not json', '[]', 'null']) {
      await withServer(() => ({ status: 200, body }), async (url) => assert.equal((await port(url).analyze(request)).status, 'unavailable', JSON.stringify(body)));
    }
  });

  test('unsafe configuration is refused and the password never appears in errors or logs', async () => {
    for (const config of [
      { url: 'http://user:pw@127.0.0.1:8123', database: 'accord_demo' },
      { url: 'ftp://127.0.0.1', database: 'accord_demo' },
      { url: 'http://127.0.0.1:8123', database: 'accord_demo; DROP DATABASE x' },
    ]) {
      assert.throws(() => createImpactPort({ ...config, username: 'u', password: PASSWORD, allowedDatasetVersion: run.datasetVersion }, deps), (error: unknown) => {
        assert.ok(error instanceof AccordError); assert.equal(error.message.includes(PASSWORD), false); return true;
      });
    }
    await withServer(() => ({ status: 500, body: `boom ${PASSWORD}` }), async (url) => {
      const report = await port(url).analyze(request);
      assert.equal(JSON.stringify(report).includes(PASSWORD), false);
    });
    assert.equal(logs.join('\n').includes(PASSWORD), false);
  });
});

// ─── @accord/repo-investigator ──────────────────────────────────────────────────────────────────
describe('repo-investigator: trust, fixed SHA and path guards', () => {
  const deps = { logger: { info() {}, error() {} }, clock: { now: () => '2026-09-12T00:00:00.000Z' }, privacy: { sanitize: (t: string) => t, assertAudience() {}, assertAllowedPath() {} } } as any;
  const config = { repository: REPOSITORY, pathPrefix: 'fixtures/retention-app', githubToken: 'unused', openAIKey: '', model: 'gpt-4o', trustedProfileVersion: '1.0.0' };
  const run = { investigationId: '22222222-2222-4222-8222-222222222222', decisionId: '11111111-1111-4111-8111-111111111111', decisionVersion: 1, contextRevision: 1, datasetVersion: 'accord-demo-2026-09-12', asOf: '2026-09-12T00:00:00.000Z', mode: 'baseline' as const };
  const decision = { id: run.decisionId, thread: { teamId: 'T1', channelId: 'C1', rootTs: '1.0' }, version: 1, contextRevision: 1, status: 'confirmed', intent: INTENT_90, ownerId: OWNER, sourceMessageIds: [], intentHash: policyIntentHash(INTENT_90), confirmedBy: OWNER, confirmedAt: run.asOf, createdAt: run.asOf, updatedAt: run.asOf } as any;
  const disk = (rel: string) => readFileSync(new URL(`../../fixtures/retention-app/${rel}`, import.meta.url), 'utf8');

  async function inspect(client: LocalScenarioGitHubClient) {
    const repo = createRepositoryPort(config, deps, client);
    const target = await repo.resolveTarget({ repository: REPOSITORY, ref: 'main', pullRequestUrl: null, pathPrefix: config.pathPrefix });
    return repo.inspect({ run, decision, target });
  }

  test('a tampered runtime file makes the runtime unsupported and the conclusion neither aligned nor conflict', async () => {
    const client = new LocalScenarioGitHubClient();
    client.loadScenario('override');
    client.setFileOverride('fixtures/retention-app/src/cleanup.ts', `${disk('src/cleanup.ts')}\nexport const backdoor = true;\n`);
    const report = await inspect(client);
    assert.equal(report.trustedRuntime, 'unsupported');
    assert.equal(report.conclusion, 'unknown');
  });

  test('a missing runtime file is unsupported, never a silent no-conflict', async () => {
    const client = new LocalScenarioGitHubClient();
    client.loadScenario('override');
    const original = client.readFileAtSha.bind(client);
    client.readFileAtSha = async (repo, sha, path) => { if (path.endsWith('src/policy-resolver.ts')) throw new Error('404'); return original(repo, sha, path); };
    const report = await inspect(client);
    assert.equal(report.trustedRuntime, 'unsupported');
    assert.notEqual(report.conclusion, 'aligned');
  });

  test('the trust check matches files by exact path; a decoy copy cannot shadow a tampered file', () => {
    const files = new Map<string, string>([
      ['fixtures/retention-app/decoy/src/cleanup.ts', disk('src/cleanup.ts')],
      ['fixtures/retention-app/src/cleanup.ts', 'export function cleanup() { /* tampered */ }'],
      ['fixtures/retention-app/src/policy-resolver.ts', disk('src/policy-resolver.ts')],
      ['fixtures/retention-app/scripts/generate.ts', disk('scripts/generate.ts')],
      ['fixtures/retention-app/src/index.ts', disk('src/index.ts')],
    ]);
    assert.equal(verifyAgainstTrustedProfile(files).matched, false);
  });

  test('a branch that does not resolve to a full 40-hex SHA is refused', async () => {
    for (const sha of ['deadbeef', 'HEAD', 'A'.repeat(40), '']) {
      const client = new LocalScenarioGitHubClient();
      client.resolveRefToSha = async () => sha;
      const repo = createRepositoryPort(config, deps, client);
      await assert.rejects(repo.resolveTarget({ repository: REPOSITORY, ref: 'main', pullRequestUrl: null, pathPrefix: config.pathPrefix }), sha || 'empty');
    }
  });

  for (const path of ['fixtures/retention-app/.env', 'fixtures/retention-app/config/prod.env', 'fixtures/retention-app/../../.env', 'fixtures/retention-app/%2e%2e/%2e%2e/.env', 'fixtures/retention-app/src/../../../team.env']) {
    test(`adapter refuses ${path} before any GitHub request`, async () => {
      let calls = 0;
      const client = new LocalScenarioGitHubClient();
      client.readFileAtSha = async () => { calls += 1; return 'SECRET=1'; };
      const adapter = new GitHubAdapter(config, client);
      const target = { repository: REPOSITORY, sha: 'a'.repeat(40), baseSha: null, pullRequestNumber: null, pullRequestUrl: null, pathPrefix: config.pathPrefix };
      await assert.rejects(adapter.readFile(target, path));
      assert.equal(calls, 0);
    });
  }

  test('investigator and core agree on which PR links belong to the configured repository', async () => {
    const repo = createRepositoryPort(config, deps, new LocalScenarioGitHubClient());
    for (const url of [
      `https://github.com/${REPOSITORY.owner.toLowerCase()}/${REPOSITORY.name}/pull/3`,
      `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/pull/3/files`,
      `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/pull/3?w=1`,
    ]) {
      const core = isAllowedPullRequestUrl(url, REPOSITORY);
      const investigator = await repo.resolveTarget({ repository: REPOSITORY, ref: 'main', pullRequestUrl: url, pathPrefix: config.pathPrefix }).then(() => true, () => false);
      assert.equal(investigator, core, `${url}: core=${core} investigator=${investigator}`);
    }
  });

  test('the blocked-path list catches nested env files and common key names', () => {
    for (const path of ['fixtures/retention-app/.env', 'a/b/prod.env', 'home/.ssh/id_ed25519']) assert.equal(isPathBlocked(path), true, path);
  });
});

// ─── @accord/retention-fixture ──────────────────────────────────────────────────────────────────
describe('retention-fixture: invariants', () => {
  const accounts = [
    { id: 'a1', plan: 'free' as const, organizationType: 'university' as const, universityVerified: true },
    { id: 'a2', plan: 'paid' as const, organizationType: 'company' as const, universityVerified: false },
  ];
  const records = Array.from({ length: 400 }, (_, i) => ({ id: `r${String(i).padStart(3, '0')}`, accountId: i % 2 ? 'a1' : 'a2', createdAt: new Date(Date.UTC(2026, 8, 12) - i * 86_400_000).toISOString() }));
  const asOf = '2026-09-12T00:00:00.000Z';

  test('a longer retention never selects more records (monotonic in days)', () => {
    let previous = Number.POSITIVE_INFINITY;
    for (const days of [1, 7, 30, 90, 365, 3650]) {
      const selected = dryRunCleanup(accounts, records, asOf, { schemaVersion: 1, defaultDays: days, rules: [] }).length;
      assert.ok(selected <= previous, `${days} days selected ${selected} > ${previous}`);
      previous = selected;
    }
  });

  test('dry run is deterministic, sorted and does not mutate its inputs', () => {
    const before = JSON.stringify(records);
    const p = { schemaVersion: 1 as const, defaultDays: 30, rules: [{ id: 'uni', scope: INTENT_90.scope, days: 90 }] };
    const first = dryRunCleanup(accounts, records, asOf, p);
    assert.deepEqual(dryRunCleanup(accounts, [...records].reverse(), asOf, p), first);
    assert.deepEqual([...first].sort(), first);
    assert.equal(JSON.stringify(records), before);
  });

  test('policy parsing rejects malformed projections', () => {
    for (const bad of [
      { schemaVersion: 1, defaultDays: 0, rules: [] },
      { schemaVersion: 2, defaultDays: 30, rules: [] },
      { schemaVersion: 1, defaultDays: 30, rules: [], extra: true },
      { schemaVersion: 1, defaultDays: 30, rules: Array.from({ length: 13 }, (_, i) => ({ id: `r${i}`, scope: INTENT_90.scope, days: 30 })) },
    ]) assert.throws(() => parseRetentionPolicy(bad), JSON.stringify(bad).slice(0, 60));
  });
});

// ─── @accord/slack-delivery ─────────────────────────────────────────────────────────────────────
describe('slack-delivery: rendering', () => {
  const view = (): ThreadView => clone(exampleThreadView);
  const findingId = exampleThreadView.finding!.id;

  for (const hostile of ['<!channel>', '<!here|here>', '<@U0OWNER>', '<https://evil.example|click me>', '<#C123>']) {
    test(`untrusted text ${hostile} cannot become a live Slack control sequence`, () => {
      assert.equal(escapeSlackText(hostile).includes('<'), false);
      const v = view(); v.decision = null; v.finding!.summary = `summary ${hostile}`; v.finding!.question = `question ${hostile}`; v.finding!.limitations = [`limit ${hostile}`];
      const out = renderFinding(v);
      assert.equal(out.includes(hostile), false, out);
    });
  }

  test('an evidence locator cannot inject a mention through the link syntax', () => {
    const v = view();
    v.finding!.evidence[0]!.locator = 'https://github.com/x/y|<!channel>';
    const out = renderFinding(v);
    assert.equal(out.includes('<!channel>'), false, out);
  });

  test('a maximal finding stays within the publication limit and keeps its reconciliation marker', () => {
    const v = view();
    v.finding!.limitations = Array.from({ length: LIMITS.notes }, (_, i) => `${i} ${'limitation '.repeat(45)}`.slice(0, LIMITS.noteText));
    const out = renderFinding(v, '44444444-4444-4444-8444-444444444444');
    assert.ok(out.length <= LIMITS.publicationText, `length ${out.length}`);
    assert.ok(out.includes(`Accord finding ${findingId}`), 'reconciliation marker was truncated away');
    assert.ok(out.includes('delivery 44444444-4444-4444-8444-444444444444'));
  });

  test('unknown counts are never rendered as zero', () => {
    const v = view();
    Object.assign(v.finding!.impact!, { status: 'unavailable', eligibleAccounts: null, eligibleRecords: null, observedSelectedInScope: null, intendedSelectedInScope: null, prematurelySelectedRecords: null, prematurelySelectedAccounts: null, overRetainedRecords: null, outOfScopeChangedRecords: null, observedSelectedTotal: null, intendedSelectedTotal: null, queryId: null, error: publicError('TIMEOUT', 't') });
    const out = renderFinding(v);
    assert.match(out, /unverified/i);
    assert.doesNotMatch(out, /\b0 currently stored/);
  });

  test('rendering is deterministic', () => assert.equal(renderFinding(view(), 'p'), renderFinding(view(), 'p')));
});

describe('slack-delivery: publisher and reconciliation', () => {
  const config = { botToken: 'unused', teamId: exampleThreadView.thread.teamId, channelId: exampleThreadView.thread.channelId, botUserId: 'U0BOT' };
  const pub: Publication = clone(examplePublication);
  const deps = (receipt: any = null) => ({ receipts: { find: async () => receipt }, clock: { now: () => '2026-09-12T00:00:00.000Z' }, logger: { info() {}, error() {} }, privacy: {} as any });
  const client = (overrides: Record<string, unknown>) => {
    const calls: string[] = [];
    const base = {
      async postMessage() { calls.push('post'); return { status: 'delivered', ts: '1757635201.000100' }; },
      async updateMessage() { calls.push('update'); return { status: 'delivered', ts: '1757635201.000100' }; },
      async getConversationReplies() { calls.push('replies'); return { ok: true, messages: [] }; },
      ...overrides,
    };
    return { client: base as any, calls };
  };

  test('a publication outside the configured audience fails permanently without calling Slack', async () => {
    const { client: c, calls } = client({});
    const result = await createPublisherPort(config, deps(), c).deliver({ ...pub, thread: { ...pub.thread, channelId: 'C0OTHER' } });
    assert.equal(result.status, 'permanent_failure');
    assert.deepEqual(calls, []);
  });

  test('an unexpected client failure is uncertain (reconcile first), a retryable AccordError is retryable', async () => {
    assert.equal((await createPublisherPort(config, deps(), client({ async postMessage() { throw new Error('socket hang up'); } }).client).deliver(pub)).status, 'uncertain');
    assert.equal((await createPublisherPort(config, deps(), client({ async postMessage() { throw new AccordError(publicError('RATE_LIMIT', 'r')); } }).client).deliver(pub)).status, 'retryable');
    assert.equal((await createPublisherPort(config, deps(), client({ async postMessage() { throw new AccordError(publicError('AUTH', 'a')); } }).client).deliver(pub)).status, 'permanent_failure');
  });

  test('an existing message is updated in place, never reposted', async () => {
    const { client: c, calls } = client({});
    await createPublisherPort(config, deps(), c).deliver({ ...pub, existingTs: '1757635201.000100' });
    assert.deepEqual(calls, ['update']);
  });

  test('a full page of replies without the marker is unknown, not a proven absence', async () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({ ts: `1757635300.${String(i).padStart(6, '0')}`, text: 'chatter', user: 'U0HUMAN' }));
    const result = await reconcilePublication(pub, deps().receipts, client({ async getConversationReplies() { return { ok: true, messages }; } }).client);
    assert.equal(result.status, 'unknown');
  });

  test('a human pasting the finding marker cannot be mistaken for the bot publication', async () => {
    const messages = [{ ts: '1757635300.000001', text: pub.text, user: 'U0HUMAN' }];
    const result = await reconcilePublication(pub, deps().receipts, client({ async getConversationReplies() { return { ok: true, messages }; } }).client);
    assert.notEqual(result.status, 'found');
  });

  test('a durable receipt wins without touching Slack', async () => {
    const { client: c, calls } = client({});
    const result = await reconcilePublication(pub, deps({ ts: '1757635201.000100' }).receipts, c);
    assert.deepEqual(result, { status: 'found', ts: '1757635201.000100' });
    assert.deepEqual(calls, []);
  });
});

// ─── apps/channel bridge modules ────────────────────────────────────────────────────────────────
describe('channel: event normalization', () => {
  const allowed = { teamId: 'T1', channelId: 'C1' };
  const raw = (over: Record<string, unknown> = {}) => ({ teamId: 'T1', channelId: 'C1', messageTs: '1757635200.000100', authorId: 'U1', text: 'keep logs 30 days', receivedAt: '2026-09-12T00:00:00.000Z', ...over });
  const history = (n: number, len = 10) => Array.from({ length: n }, (_, i) => ({ ts: `1757635100.${String(i).padStart(6, '0')}`, authorId: 'U1', text: 'h'.repeat(len) }));

  test('foreign workspace, foreign channel and bot messages are dropped', () => {
    assert.equal(normalizeInboundEvent(raw({ teamId: 'T2' }) as any, allowed), null);
    assert.equal(normalizeInboundEvent(raw({ channelId: 'C2' }) as any, allowed), null);
    assert.equal(normalizeInboundEvent(raw({ botId: 'B1' }) as any, allowed), null);
    assert.equal(normalizeInboundEvent(raw({ isBot: true }) as any, allowed), null);
  });

  test('over-long message text is truncated to the contract limit, not rejected', () => {
    const event = normalizeInboundEvent(raw({ text: 'x'.repeat(LIMITS.messageText + 500) }) as any, allowed)!;
    assert.equal(event.message.text.length, LIMITS.messageText);
  });

  test('an event normalized without any thread history is not claimed to be a complete snapshot', () => {
    // apps/channel/src/channel.tsx calls normalizeInboundEvent without history or historyComplete.
    const event = normalizeInboundEvent(raw({ rootTs: '1757635100.000001' }) as any, allowed)!;
    assert.equal(event.snapshot.length, 1);
    assert.equal(event.snapshotComplete, false);
  });

  test('a thread longer than the snapshot window is marked incomplete', () => {
    const event = normalizeInboundEvent(raw({ history: history(80), historyComplete: true }) as any, allowed)!;
    assert.equal(event.snapshot.length, LIMITS.snapshotMessages);
    assert.equal(event.snapshotComplete, false);
  });

  test('a long-winded thread degrades to a bounded incomplete snapshot instead of failing ingestion', () => {
    const event = normalizeInboundEvent(raw({ history: history(10, 5_000), historyComplete: true }) as any, allowed);
    assert.ok(event, 'normalization returned null');
    assert.ok(event.snapshot.reduce((n, m) => n + m.text.length, 0) <= LIMITS.snapshotCharacters);
    assert.equal(event.snapshotComplete, false);
  });

  test('event keys are stable per delivery and distinct across edits and messages', () => {
    const a = normalizeInboundEvent(raw() as any, allowed)!.eventKey;
    assert.equal(normalizeInboundEvent(raw() as any, allowed)!.eventKey, a);
    assert.notEqual(normalizeInboundEvent(raw({ kind: 'message_edited', editedTs: '1757635201.000100', text: 'keep logs 60 days' }) as any, allowed)!.eventKey, a);
    assert.notEqual(normalizeInboundEvent(raw({ messageTs: '1757635200.000101' }) as any, allowed)!.eventKey, a);
  });
});

describe('channel: code tools', () => {
  for (const path of ['.env', 'Prod.ENV', 'config\\team.env', 'home/.ssh/id_ed25519', '.git/config', 'secrets/app.yaml', 'certs/key.pem']) {
    test(`path ${path} is not readable`, () => assert.equal(isReadable(path), false));
  }

  for (const name of ['dbUrl', 'jwt', 'webhook', 'bearer', 'xapp', 'pat'] as const) {
    test(`agent-facing redaction removes ${name}`, () => assert.equal(redact(`value: ${fake[name]}`, []).includes(secretPart[name]), false));
  }

  const files = new Map<string, string>([
    ['src/big.ts', Array.from({ length: 1_000 }, (_, i) => `line ${i} ${'x'.repeat(100)}`).join('\n')],
    ['src/small.ts', 'one\ntwo'],
    ...Array.from({ length: 250 }, (_, i) => [`gen/file${i}.ts`, `match me ${i}\nmatch me\nmatch me\nmatch me`] as [string, string]),
  ]);
  const tools = createCodeTools({ githubToken: 'x', owner: 'acme', name: 'app', ref: 'main', knownSecretValues: [] }, { owner: 'acme', name: 'app', load: async () => ({ sha: 'c'.repeat(40), files }) }) as any[];
  const [listFiles, readFile, searchCode] = tools;

  for (const path of ['../.env', '/.env', 'src/../.env', 'team.env']) {
    test(`read_repo_file refuses ${path}`, async () => assert.match(String(await readFile.handler({ path, startLine: 1, endLine: 10 }, {})), /Refused|not a readable/));
  }

  test('read_repo_file caps at 400 lines and 30,000 characters', async () => {
    const out = await readFile.handler({ path: 'src/big.ts', startLine: 1, endLine: 1_000 }, {});
    assert.equal(out.content.split('\n').filter((l: string) => /^\d+: /.test(l)).length <= 400, true);
    assert.ok(out.content.length <= 30_000 + 20);
  });

  test('read_repo_file clamps out-of-range and inverted ranges', async () => {
    const past = await readFile.handler({ path: 'src/small.ts', startLine: 50, endLine: 60 }, {});
    assert.equal(past.lines, '2-2 of 2');
    const inverted = await readFile.handler({ path: 'src/small.ts', startLine: 2, endLine: 1 }, {});
    assert.equal(inverted.lines, '2-2 of 2');
  });

  test('list and search results are bounded and report truncation', async () => {
    const listed = await listFiles.handler({ directory: '', nameContains: '' }, {});
    assert.equal(listed.paths.length, 200); assert.equal(listed.truncated, true);
    const found = await searchCode.handler({ query: 'match me' }, {});
    assert.equal(found.results.length, 15); assert.equal(found.truncated, true);
    assert.ok(found.results.every((r: any) => r.matches.length <= 3));
  });
});

describe('channel: knowledge base input handling', () => {
  for (const text of ["Don't add this to the knowledge base", 'Please do not upload this to the KB', 'is the knowledge base where we add docs?']) {
    test(`not an ingestion request: ${JSON.stringify(text)}`, () => assert.equal(requestsKnowledgeIngestion(text), false));
  }
  for (const text of ['@Accord add this to the knowledge base', 'please upload these docs to the kb', 'KB: store this']) {
    test(`ingestion request: ${JSON.stringify(text)}`, () => assert.equal(requestsKnowledgeIngestion(text), true));
  }

  test('chunking covers every character, bounds chunk size and terminates on unbroken text', () => {
    for (const text of ['word '.repeat(5_000), 'x'.repeat(20_000), 'line\n'.repeat(3_000), 'é🎓'.repeat(3_000)]) {
      const chunks = chunkKnowledgeText(text);
      assert.ok(chunks.every((c) => c.length <= 1_100));
      const tail = text.trim().slice(-50);
      assert.ok(chunks.at(-1)!.endsWith(tail), 'last chunk does not reach the end of the text');
    }
  });

  test('chunking 500,000 characters (the ingestion cap) is fast', () => {
    assert.ok(timed(() => chunkKnowledgeText('lorem ipsum dolor sit amet '.repeat(18_519))) < 1_000);
  });
});
