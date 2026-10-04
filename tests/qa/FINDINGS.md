# QA suite: findings log

Three files, 274 tests. **210 pass, 64 fail** (two identical runs, no flakiness). Every failing test asserts behaviour promised by AGENTS.md, README.md or `docs/build-spec/`, and each failure was traced to the source line below. Nothing in product code was changed. The failures are left in place so they can be fixed and re-checked.

## Run

From the repo root (Node 22+, `npm ci` done):

| Suite | Command | Needs | Result |
|---|---|---|---|
| Component | `node --import tsx --test tests/qa/component.test.ts` | nothing | 192 tests, 42 fail |
| Scenario | `node --import tsx --test tests/qa/scenarios.test.ts` | nothing | 41 tests, 13 fail |
| Integration | `node --env-file=.env --import tsx --test tests/qa/integration.test.ts` | `docker compose -f infra/compose.yaml up -d`, `.env` | 41 tests, 9 fail |

Integration suites run in throwaway `accord_qa_*` schemas and drop them afterwards. If a variable is missing, the suite skips and names it. It never silently passes.

## Failures by severity

IDs: **C** = component, **S** = scenario, **I** = integration. When two suites hit the same root cause, the item appears once with both IDs.

### High

| # | Finding | Root cause | Type |
|---|---|---|---|
| 1 | **Secret files can be read through the repository investigator.** `fixtures/retention-app/.env`, `config/prod.env`, `../../.env`, `%2e%2e/` and `src/../../../team.env` all reach the GitHub client. (C, 6 tests) | `repo-investigator/src/github.ts:142-147` checks only the prefix and `isPathBlocked`, not `assertAllowedPath`. `config.ts:16-26` uses `/^\.env/`, which matches only at the start. | bug |
| 2 | **The shared path blocklist misses `*.env` and case variants** (`prod.env`, `.ENV`, `Config/.Env.Local`, `ID_RSA`, `id_ed25519`), although the README says they are blocked. (C, 5 tests) | `privacy/src/paths.ts:4,16`: an exact-case set with no `*.env` rule | bug |
| 3 | **A snapshot with no history is marked complete**, so the guard against confirming from an unseen earlier message never triggers in production. The same problem lets an 80-message thread trimmed to 50 still be marked complete. (C, S) | `apps/channel/src/normalize.ts:113,126`: `historyComplete ?? true`. The callers in `channel.tsx:255,310` pass no history. | bug |
| 4 | **The owner confirms, a teammate replies "+1" before the worker runs, and no decision is recorded.** (S) | `coordinator.ts:108` skips the owner's pass once a newer message exists. The newer event carries only "+1" because the bridge attaches no history for enrolled threads. | bug |
| 5 | **Out-of-order delivery reverts decisions.** "90 days", then "make it 60" delivered in reverse order, ends at 90. An edit (90 → 60) that arrives before the original also ends at 90. (S, 2 tests) | Nothing orders events by Slack `ts`. `accord-store/src/events.ts` processes in arrival order. | bug |
| 6 | **In a busy thread, findings may never arrive.** A "thanks" or a status question during an investigation cancels it, and nothing reschedules it. (S, 2 tests) | `accord-store/src/events.ts:144` cancels the investigation. The irrelevant/status path at `coordinator.ts:145` never re-enqueues it. | bug |

### Medium

| # | Finding | Root cause | Type |
|---|---|---|---|
| 7 | **A stale worker overwrites a delivered result.** A worker whose lease expired marks a delivered row `retryable`, which re-publishes it. (I) | `accord-store/src/outbox.ts:254-272`: `completeDelivery` has no `lease_owner` check | bug |
| 8 | **Two root-level finding posts.** A second finding commits while the first send is still in flight. (S) | The update-or-post choice is fixed when the finding is committed (`outbox.ts:90`), and `slack-delivery/publisher.ts:46` posts again | bug |
| 9 | **A duplicate context job creates 2 decisions and 2 investigations.** Three concurrent runs of one investigation create 3 outbox rows. (S, I) | `accord-store/src/decisions.ts:51` has no per-event processed check. `coordinator.ts:~323` skips only terminal runs. | bug |
| 10 | **Authority comes from whoever triggered the pass, not from the owner who was quoted.** The owner's earlier confirmation, processed in a teammate's turn, becomes a candidate. (S) | `coordinator.ts:139` | gap |
| 11 | **A deleted confirmation stays confirmed.** Contract 01 §4 says it must not. (S) | `processContext` ignores the event kind. The bridge never emits edits or deletes. | gap |
| 12 | **Button actions aren't idempotent or fenced** (latent: buttons aren't wired up yet). A retried click is accepted twice. Racing confirm and withdraw clicks are both accepted. (S, 2 tests) | `application.ts:136` ignores `duplicate`. Owner actions don't bump the context revision, so the check at `application.ts:148` can't fence them. | bug |
| 13 | **The finding marker is cut by the 3500-character limit**, so reconciliation can't find the message and may post a duplicate. (C) | `slack-delivery/src/renderer.ts:158-160` | bug |
| 14 | **Reconciliation can be fooled into a duplicate post or a missed one.** A full page of 50 replies without the marker is reported as `not_found` rather than `unknown`. A human who pastes the marker counts as `found`. (C, 2 tests) | `slack-delivery/src/reconcile.ts:34-40` (no pagination check, no author check) | bug |
| 15 | **`@channel` injection through an evidence locator.** `https://…\|<!channel>` passes the schema and renders live. (C) | `renderer.ts:126-128`, `accord-contracts/src/schemas.ts:163` | bug |
| 16 | **A trust-check decoy.** An untouched copy of `src/cleanup.ts` at another path vouches for the tampered real file. (C) | `repo-investigator/src/trust/profile.ts:48-53`: `endsWith`, first match wins | bug |
| 17 | **Core and the investigator disagree on which PR links are valid.** Core accepts a lowercase owner, `/files` and `?w=1`, and the investigator then rejects them. Core also accepts `https://user:token@github.com/...`. (C, 2 tests) | `repo-investigator/src/github.ts:110` vs `accord-core/src/authorization.ts:155-168` | bug |
| 18 | **A long thread fails ingestion** instead of being trimmed (more than 30k characters gives INVALID_INPUT, and the event is lost). (C) | `normalize.ts:111-128`: no character budget | bug |
| 19 | **Redaction gaps.** Slack app tokens, AWS secret keys, JWTs, URLs with embedded credentials, Slack webhooks and Bearer headers aren't caught by the shared sanitizer (6 tests). Four of these shapes also aren't caught by the agent-facing redaction (4 tests). The safe logger lets `xoxb-`/`AKIA` values through in allow-listed fields. (C, 11 tests) | `privacy/src/redaction.ts:2-9`, `apps/channel/src/code-tools.ts:31-38`, `privacy/src/logger.ts:5-13` | gap |
| 20 | **Triage misses real decisions** phrased as questions ("How about we delete… Decided."), leading with a mention, or using word durations and verbs like "hold onto … three months". (C, 4 tests) | `accord-core/src/triage.ts:6-14` | gap |
| 21 | **Running migrations on a database where `db:migrate` already ran fails in an isolated schema** (`type "vector" does not exist`). **This also breaks the existing `npm run test:integration` store suite on such a database.** (I) | `003_slack_thread_semantic_graph.sql:4,40` uses an unqualified `vector`, and `accord-store/test/support.ts:40` sets the search_path to the test schema only | bug |
| 22 | **Concurrent uploads of the same document:** 4 of 5 fail with a raw unique-constraint error. (I) | `apps/channel/src/knowledge-base.ts:219-238`: SELECT-then-INSERT, no `ON CONFLICT` | bug |
| 23 | **A licence estimate with a non-UUID ID fails entirely** instead of listing the ID as missing. (I) | `knowledge-base.ts:319`: the `$3::uuid[]` cast | bug |

### Low

| # | Finding | Root cause | Type |
|---|---|---|---|
| 24 | Concurrent `db:migrate` from two processes: one fails (`pg_type_typname_nsp_index`). (I) | `accord-store/src/migrations.ts:12-35`: no advisory lock | gap |
| 25 | A NUL character in a message gives an opaque database error (22P05) instead of `INVALID_INPUT`. (I) | `accord-contracts/src/schemas.ts:43` allows `\u0000` | bug |
| 26 | The store accepts a payload it can't read back (more than the contract limit); this is only reachable by bypassing ingress. (I) | `accord-store/src/events.ts:117`: no write-side validation | gap |
| 27 | Reply-chronology edges are missing when messages are indexed out of order. (I) | `slack-thread-knowledge.ts:~379-392`: no back-fill | gap |
| 28 | "Don't add this to the knowledge base" and similar phrases are treated as upload requests. The impact is limited because uploads are owner-only. (C, S, 4 tests) | `knowledge-base.ts:161-164`: no negation handling | bug |
| 29 | An empty owner ID matches an empty actor ID. Config already requires an owner, so this is defence in depth. (C) | `authorization.ts:38` | bug |
| 30 | A configured secret survives when it is URL-encoded. (C) | `redaction.ts:19-22` | gap |
| 31 | An impossible date (Feb 30) is rolled over to Mar 2 instead of rejected. (C) | `accord-contracts/src/canonical.ts:110-113` | bug |

## Design limits (asserted as passing `BOUNDARY:` tests)

- **Cross-thread context:** interpretation sees only its own thread, so "same as the other thread" is never resolved.
- **Cross-channel context:** one configured team and channel. Every other channel or team fails closed. No context carries across channels.

## Not covered (needs a seam or live services)

- The owner-only upload check and `/traces/stream` token auth live in non-exported code in `channel.tsx`/`server.ts`.
- The investigator's LLM loop chooses which files get trust-checked (`repo-investigator/src/tools.ts:159`). Testing it needs a model double.
- `LiveGitHubClient` includes response bodies in thrown errors (`github.ts:30-31`). This is a possible leak and wasn't exercised.
- The ClickHouse 15 s timeout path, and live Slack/Trigger/LLM behaviour (`npm run test:live`).

## Environment notes

- `ACCORD_TEST_DATABASE_URL` in `team.env` points at the **dev** database. Tests are safe only because they run in isolated schemas. Point it at a separate database anyway.
- On Windows, `npm test`/`npm run verify` run **0** workspace tests and still pass, because single-quoted globs aren't expanded by cmd.exe. The commands above aren't affected.
