# Fog Mode — AWS-Compatible Event-Driven Architecture & Local Proof Guide

**Project:** Fog Mode | **Team:** NeuralNexus | **Hackathon:** AWS Winter Hacks 2026

> [!IMPORTANT]
> **Environment & Deployment Boundary:** Fog Mode uses an AWS SAM template (`template.yaml`) and Lambda-compatible TypeScript handlers (`api.ts`, `monitorTick.ts`) bundled via `npm run build:lambdas`. All executed runtime and `npm run aws:proof` checks run against **local AWS emulators** (`DynamoDB Local` on `http://127.0.0.1:8000` and `LocalStack` EventBridge Scheduler + SQS on `http://127.0.0.1:4566`) with local Node workers (`sqsWorker.ts`, `outboxWorker.ts`, `telegramWorker.ts`) invoking handlers directly. No live AWS cloud deployment or automatic LocalStack Community Lambda container execution is claimed.

---

## 1. Problem & Why Event-Driven Monitoring Matters

When fog delays long-distance Indian trains, passengers face rolling predicted arrival times and multi-hour connection uncertainty before a connecting train departs. Polling a railway API inside every client HTTP request wastes quota, risks rate-limit lockouts, and misses timely escalations while a user is offline.

An event-driven pipeline solves this by:
- Decoupling **time triggers** (1-minute EventBridge Scheduler ticks) from **work buffering** (SQS with redrive/DLQ).
- Coordinating multi-journey evaluations under strict **upstream API budget protection**, **adaptive polling intervals**, **lease fencing**, and **deterministic tick deduplication**.
- Persisting every state transition, risk evaluation, and notification intent inside a single atomic DynamoDB transaction before asynchronous outbox delivery.

---

## 2. Current Implemented AWS-Compatible Architecture

The runtime uses identical TypeScript domain logic (`shared/engine/**`), repositories (`backend/repositories/dynamoRepo.ts`), services (`backend/services/**`), and Lambda-compatible handlers (`backend/handlers/api.ts`, `backend/handlers/monitorTick.ts`) bundled via `npm run build:lambdas` for AWS SAM (`template.yaml`).

---

## 3. Architecture Diagram

```mermaid
flowchart TD
    EB["EventBridge Scheduler (rate 1 minute, UTC)"] -->|"MONITOR_TICK JSON"| SQS["SQS Main Queue (fog-monitor)"]
    SQS -->|"RedrivePolicy maxReceiveCount=3"| DLQ["SQS Dead Letter Queue (fog-monitor-dlq)"]
    SQS -->|"Local poller (sqsPoller.ts -> pollSqsOnce)"| MT["Lambda-Compatible Monitor Handler (monitorTick.ts)"]
    MT --> MS["Monitor Service (monitorService.ts)"]
    MS -->|"Coordinator + BudgetRepo"| SP["Snapshot Provider (SIMULATED / RECORDED / LIVE)"]
    MS -->|"Deterministic Risk + Policy"| ENG["Shared Engine (evaluate.ts + policy.ts)"]
    ENG -->|"TransactWriteCommand"| DDB["DynamoDB Single Table (PK/SK, GSI1, ttl)"]
    DDB -->|"PENDING Outbox Items"| OB["Outbox Service (outboxService.ts)"]
    OB --> DS["DashboardSink (DASH# records)"]
    OB -.->|"Optional when Telegram enabled"| TG["TelegramOutboxSink (@FogModeAlertsBot)"]
    API["Lambda-Compatible API Handler (api.ts)"] -->|"Allowlisted Reads & Token-Protected Routes"| DDB
    TW["Long-Polling Telegram Worker (telegramWorker.ts)"] -->|"getUpdates /ack & /alt callbacks"| DDB
```

---

## 4. EventBridge Scheduler Responsibility

- Configured in [`template.yaml`](../template.yaml) as `FogMonitorSchedule` (`fog-monitor-1m`, `rate(1 minute)`, `FlexibleTimeWindow.Mode: OFF`, declaring `State: ENABLED` for deployed cloud SAM stacks) assuming `FogMonitorSchedulerRole` (`sqs:SendMessage` scoped solely to `FogMonitorQueue.Arn`).
- Emits `{"type":"MONITOR_TICK","tickId":"<aws.scheduler.execution-id>","scheduledAt":"<aws.scheduler.scheduled-time>"}`.
- Outside active local live-proof windows on LocalStack, the persistent local schedule `fog-monitor-1m` is kept **`DISABLED`** (`npm run scheduler:pause`), while `npm run aws:proof` creates and deletes its own isolated `fog-monitor-proof-schedule-<id>`.

---

## 5. SQS Main Queue & Dead-Letter Queue (DLQ)

- `FogMonitorQueue` (`fog-monitor`): buffers scheduled ticks, configures visibility timeouts and long polling (`ReceiveMessageWaitTimeSeconds`), and deletes messages **only** if excluded from `batchItemFailures` in `pollSqsOnce()` (`backend/workers/sqsPoller.ts`).
- `FogMonitorDLQ` (`fog-monitor-dlq`, `MessageRetentionPeriod: 1209600` = 14 days): receives poison/repeatedly failing messages once `maxReceiveCount: 3` expires (`localstack.e2e.test.ts` Test 2 verifies genuine poison message redrive).

---

## 6. Lambda-Compatible Monitor Handler

- [`backend/handlers/monitorTick.ts`](../backend/handlers/monitorTick.ts) exposes AWS Lambda SQS entrypoint `monitorTickHandler(event, context)` and dependency-injected factory `createMonitorTickHandler(deps)`.
- **Local emulation vs Cloud Lambda:** Locally (`sqsWorker.ts` and `npm run aws:proof`), Node runs `pollSqsOnce()` to long-poll LocalStack SQS and directly invokes `createMonitorTickHandler()`. In cloud AWS deployment, SAM `MonitorTickSQS` (`BatchSize: 5`, `FunctionResponseTypes: [ReportBatchItemFailures]`) maps SQS directly to `FogModeMonitorTickFunction`.

---

## 7. DynamoDB Single-Table Design (`FogMode`)

Implemented in [`backend/repositories/dynamoRepo.ts`](../backend/repositories/dynamoRepo.ts) and bootstrapped idempotently by `ensureFogModeTable()` (`backend/repositories/bootstrap.ts`) with single-table `PK` / `SK`, `GSI1` (`gsi1pk` / `gsi1sk`, `ProjectionType: ALL`), and `ttl` enabled:

| Entity | Partition Key (`PK`) | Sort Key (`SK`) | Index / Purpose |
| --- | --- | --- | --- |
| Journey | `JOURNEY#<journeyId>` | `META` | `GSI1` (`gsi1pk = DUE`, `gsi1sk = <nextCheckAtUtc>`) while `status = ACTIVE` for due monitoring; `GSI1` removed when closed/stopped |
| Acknowledgement | `JOURNEY#<journeyId>` | `ACK` | Monotonic `ackVersion` + suppressed episode/level |
| Risk History | `JOURNEY#<journeyId>` | `RISK#<timestampUtc>` | Audit log (`7-day` TTL + application expiry checks) |
| Notification Outbox | `JOURNEY#<journeyId>` | `NOTIF#<outboxKey>` | Idempotent `PENDING -> CLAIMED -> SENT / SUPPRESSED / PERMANENT_FAILED` delivery; sparse **`GSI1` (`gsi1pk = OUTBOX_PENDING`, `gsi1sk = <nextAttemptAtUtc>#<createdAtUtc>#<outboxKey>`)** while pending/retrying/claimed, stripped on terminal states |
| Dashboard Item | `JOURNEY#<journeyId>` | `DASH#<notificationKey>` | Clean UI notification projection |
| Tick Marker | `JOURNEY#<journeyId>` | `TICK#<tickId>` | Durable processed-tick deduplication (`24h` TTL) |
| Snapshot Cache | `SNAP#<label>#<train>#<date>` | `LATEST` | Monotonic `sourceUpdatedAt` + logical TTL cache |
| API Budget | `BUDGET#<cycleKey>` | `RAILRADAR` | Pre-request atomic monthly reserve (`reserveFloor >= 150`) |
| B4 Proof Campaign | `PROOF_CAMPAIGN#B4` | `META` | Cumulative `<= 40` attempt cap per billing cycle |
| Watchdog | `WATCHDOG#MONITOR` | `STATE` | Tick and heartbeat diagnostics |
| Telegram Binding & Chat Links | `TG_BIND#<codeHash>`, `TG_CHAT#<chatId>` | `META`, `JOURNEY#<journeyId>` | Single-use 15m SHA-256 binding codes and chat-to-journey lookup |
| Telegram Poller & Dedupe | `TELEGRAM_POLLER`, `TELEGRAM_UPDATE#<updateId>` | `OFFSET` \| `LEASE`, `DEDUPE` | Single-writer long-polling offset/lease fencing and update idempotency |
| Route Alternatives | `ALTS#<cacheKey>`, `ALTS_CLAIM#<claimKey>` | `LATEST`, `STATE` | `600s` route cache (`PK` normalized `LIVE#from#to#date#livetrue`) and `60s` per-journey cooldown |

---

## 8. Transactional Outbox

`DynamoJourneyRepo.commitTickEvaluation()` executes an atomic `TransactWriteCommand` storing up to **five** coordinated items under **one lease fence**:
1. Conditional update on `JOURNEY#<journeyId> / META` (rejects expired or stolen `leaseToken` and checks matching `ackVersion`, updating `GSI1` `DUE` next check or removing it when terminal).
2. `ConditionCheck` on `JOURNEY#<journeyId> / ACK` (`ackVersion` consistency so late `"Got it"` ACKs never race alert emission).
3. Conditional `Put` on `JOURNEY#<journeyId> / TICK#<tickId>` (`attribute_not_exists(PK)` deduplication).
4. Optional `Put` on `JOURNEY#<journeyId> / RISK#<timestampUtc>` for evaluation history.
5. Conditional `Put` on `JOURNEY#<journeyId> / NOTIF#<outboxKey>` (`PENDING` outbox records carrying sparse `gsi1pk = 'OUTBOX_PENDING'`, handling duplicate intent conflicts cleanly without aborting valid journey updates).

---

## 9. Dashboard Delivery (`DashboardSink`)

`outboxService.runOutboxOnce()` claims `PENDING` (or expired `CLAIMED` / due `RETRY`) intents with lease fencing, re-evaluates suppression rules against current `Journey` + `ACK` state, and routes `DASHBOARD` records to `DashboardSink`, writing `DASH#<notificationKey>` idempotently (`externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A'`) and marking `NOTIF#` as `SENT` without any external network call.

---

## 10. Telegram Worker Integration vs. SAM Template

Important execution distinction:
- **`template.yaml` declares TWO Lambda functions (and does NOT declare or schedule Telegram ingestion):** `FogModeApiFunction` (`api.apiHandler`) and `FogModeMonitorTickFunction` (`monitorTick.monitorTickHandler`).
- **Active local Telegram workers (`telegramWorker.ts` + `outboxWorker.ts`):** [`backend/workers/telegramWorker.ts`](../backend/workers/telegramWorker.ts) runs an independent local Node long-polling process invoking `pollTelegramOnce()` (protected by single-writer `TELEGRAM_POLLER / LEASE` + `OFFSET` items in DynamoDB and `PENDING_CONFIRMATION` send-before-`SENT` handling), while [`outboxWorker.ts`](../backend/workers/outboxWorker.ts) delivers outbound alerts via `TelegramOutboxSink`. Neither worker is deployed or triggered by EventBridge in `template.yaml`.
- **Unwired Lambda helper:** [`backend/handlers/telegramPoller.ts`](../backend/handlers/telegramPoller.ts) exists as a Lambda-compatible polling helper wrapper (covered by unit tests, **not** wired into `template.yaml` or `scripts/build-lambdas.mjs`).
- **Future cloud design note:** If deployed to AWS Cloud, Telegram ingestion should either expose a secured API Gateway webhook route (`X-Telegram-Bot-Api-Secret-Token`) invoking `processTelegramUpdate` or explicitly add an EventBridge-scheduled poller resource in `template.yaml`.

---

## 11. Tick Deduplication & Lease Behavior

- `resolveLogicalTick()` derives `tickId = tick_<YYYY-MM-DDTHH:mm>` strictly from Scheduler `scheduledAt` (falling back to immutable SQS `SentTimestamp` when unexpanded), so SQS redeliveries or duplicate executions within the same scheduled minute converge to the identical deduplication key.
- `runMonitorTick()` checks both `journey.lastProcessedTickId`, durable `TICK#` existence, chronological `tick.scheduledAt >= journey.lastTickScheduledAt`, and exclusive `claimLease(leaseToken)` before touching upstream snapshots or persistence.

---

## 12. Budget Protection

- Every live call goes through `ProofRequestGuard` and pre-request `BudgetRepo.tryConsume(..., { requireSynced: true })` protecting the mandatory `150` monthly reserve floor (`500` monthly ceiling -> `effectiveLimit <= 350`).
- B5's `npm run aws:proof` executes strictly in `SIMULATED` mode with `ScenarioProvider`, `0` upstream API keys, `0` RailRadar HTTP requests, and `0` mutations to the real `FogMode` budget item.

---

## 13. Failure & Recovery Behavior

- Handler errors throw or return `batchItemFailures` items so `pollSqsOnce()` skips deleting failed messages, letting SQS redeliver up to `maxReceiveCount: 3` before moving poison ticks to `fog-monitor-dlq`.
- In `aws:proof`, partial resource initialization, scheduler timeout, wrong target ARN, corrupted correlation, outbox/API assertion failure, and cleanup failures all return non-zero exit codes (`overallResult: 'FAIL'`), redact secrets/paths, and emit exact manual cleanup recovery commands for isolated proof resources.

---

## 14. LocalStack & DynamoDB Local Limitations

- LocalStack Community runs EventBridge Scheduler and SQS locally, but local Node scripts host the polling worker (`sqsWorker.ts` / `pollSqsOnce`) rather than AWS cloud Lambda service triggers.
- DynamoDB Local `-sharedDb` / credential namespaces isolate host scripts vs SAM containers (`DYNAMODB_LOCAL_ACCESS_KEY_ID`).
- LocalStack Scheduler timing (`rate(1 minute)`) depends on container clock/scheduler polling cadence (`~1–75 seconds`) rather than AWS production SLA jitter.
- IAM policies declared in `template.yaml` (scoped to `FogModeTable`, `GSI1`, and `FogMonitorQueue.Arn` with no wildcard `*` resources) are validated structurally (`backend/infrastructure/template.test.ts` + `sam validate --lint`), not enforced dynamically by LocalStack Community IAM simulators.
- Protected endpoints (`GET /journeys/:id/alternatives`, `POST /acknowledge`, `POST /stop`, `GET /notifications`, `POST /telegram/link`) enforce header-only `Authorization: Bearer <token>` or `X-Journey-Token: <token>` against SHA-256 `tokenHash`, while `GET /journeys/:id`, `/risk`, and `/history` return allowlisted public summaries/evaluations without exposing tokens, `telegramChatId`, claim/lease tokens, or notification message text.

---

## 15. Lambda-Compatible Handlers, SAM Local, LocalStack Emulation & Cloud Deployment

| Execution Layer | What Exists Today | Status |
|---|---|---|
| **Lambda-Compatible Handlers** | `backend/handlers/api.ts` & `backend/handlers/monitorTick.ts` bundled to `dist/lambdas/` via `npm run build:lambdas` (`esbuild`); tested in-process and invoked locally by Node servers/workers. | **Implemented & Tested Locally** |
| **AWS SAM Local** | `template.yaml` validates cleanly (`sam validate --lint` + offline `backend/infrastructure/template.test.ts`); `sam local start-api` serves the API on port `3000`. | **Validated Locally** |
| **LocalStack + DynamoDB Local + Node Workers** | `DynamoDB Local` (`:8000`) + `LocalStack` (`:4566` EventBridge Scheduler -> SQS -> DLQ) driven locally by Node workers (`sqsWorker.ts`, `outboxWorker.ts`, `telegramWorker.ts`) and verified end to end by `npm run aws:proof` (`SIMULATED`) and `test:ddb` / `test:localstack`. | **Implemented & Verified Locally** |
| **AWS Cloud Deployment** | Cloud deployment (`sam deploy`), SSM SecureString / Secrets Manager injection for secrets, API Gateway custom domain/throttling/WAF, cloud Telegram webhook/poller wiring, and CloudWatch alarms on `fog-monitor-dlq`. | **Not Deployed** |

---

## 16. Independently Reproducing `npm run aws:proof`

Ensure Docker Desktop is running with `dynamodb-practice` (`127.0.0.1:8000`) and `localstack-practice` (`127.0.0.1:4566` with `sqs,scheduler`), then run in Windows CMD:

```cmd
npm run aws:proof
```
For machine-readable redacted JSON output:
```cmd
npm run aws:proof -- --json
```
*(No `.env`, API keys, Telegram bot tokens, or pre-existing `FogMode` mutations are required.)*

---

## 17. Interpreting Proof Stages (Stages A–H)

| Stage | Meaning |
| --- | --- |
| `DynamoDB Local reachable` / `LocalStack SQS and Scheduler reachable` | Endpoints passed local allowlist check and responded to `ListTables` / `ListQueues` / `ListSchedules`. |
| `Isolated resources created` | Verified zero pre-existing name collision (`DescribeTable`, `GetQueueUrl`, `GetSchedule`), then tracked creation ownership immediately after `CreateTableCommand` and `CreateQueueCommand` (binding trusted local URLs before `validateSafeLocalQueueUrl`, `KeySchema`/`GSI1`/`TTL`, and `RedrivePolicy` checks). Ambiguous pre-confirmation create failures mark `UNVERIFIED_OWNERSHIP` without blind deletion. |
| `Scheduler delivered monitor tick to SQS` | Real LocalStack `CreateScheduleCommand` (`rate(1 minute)`) enqueued a tick into `mainQueueUrl` with proof correlation tag, then deleted the temp schedule and verified its absence. |
| `Worker processed monitor tick` | `pollSqsOnce` received the Scheduler-enqueued message, validated correlation tag, invoked `createMonitorTickHandler`, and deleted it after commit. |
| `Risk engine evaluated connection` / `DynamoDB state persisted` / `Transactional outbox created` | `12367 -> 20801 @ PNBE` (`luggage` `25m` req vs `20m` simulated gap) evaluated `CRITICAL`, persisted Journey + 1 History + `TICK#` marker + `PENDING` outbox item. |
| `Dashboard notification delivered` | `runOutboxOnce()` + `DashboardSink` transitioned `PENDING -> SENT` and saved `DASH#` notification (zero Telegram/external calls). |
| `Protected API authorization verified` | In-process `createApiHandler` rejected missing/invalid auth (`401`) and served authenticated notification (`200`), redacting tokens. |
| `Duplicate tick protection verified` | Controlled SQS replay matched `MessageId`, `type: 'MONITOR_TICK'`, `source`, input `tickId`, exact UTC `scheduledAt`, and `resolveLogicalTick().tickId` at `nextCheckAt` (`due=1`), while non-invasive public `RepoBundle` instrumentation confirmed `priorTickMarkerVerified=true`, `leaseClaims=0`, `commits=0`, and `0/0/0` history/notification/dashboard deltas (`OBSERVED_IDEMPOTENT_BEHAVIOR`). |
| `Temporary resources cleaned up` | Finalized AFTER `finally` completes so cleanup status (`NOTHING_CREATED`, `DELETED_AND_VERIFIED`, `CLEANUP_FAILED`, or `UNVERIFIED_OWNERSHIP`) determines `overallResult`. Deletes ONLY resources owned by this run via trusted local SDK configs/URLs, verifies absence (`GetSchedule`, `GetQueueUrl`, `DescribeTable`), and forces `overallResult = 'FAIL'` (exit `1`) on cleanup failures or unverified ownership. |

---

## 18. Troubleshooting & Safe Cleanup

- **If `ECONNREFUSED 127.0.0.1:8000` or `4566`:** Start your local DynamoDB Local and LocalStack Docker containers first (`aws:proof` never modifies Docker containers or triggers `aws:bootstrap`).
- **If Scheduler times out:** Confirm LocalStack includes `scheduler` in `SERVICES` (`docker-compose.yml` specifies `SERVICES=sqs,scheduler,lambda,logs`) and increase `--scheduler-timeout-ms` if host CPU is slow. (`vitest.localstack.config.ts` enforces `fileParallelism: false` and `testTimeout: 140000` so concurrent tests do not starve LocalStack Scheduler delivery.)
- **If partial cleanup fails or ownership is unverified:** Use only the exact printed recovery commands for `FogMode_proof_<runId>` / `fog-monitor-proof-*` — **never** delete `FogMode`, `fog-monitor`, or `fog-monitor-dlq`.

---

## 19. Limitations & Honest Evidence Boundaries

- Proof evaluates deterministic `SIMULATED` railway data and invokes the Lambda-compatible API & monitor handlers locally in Node rather than in deployed cloud AWS Lambda/API Gateway.
- Stage G duplicate replay reports `OBSERVED_IDEMPOTENT_BEHAVIOR` from measured message validation and public `RepoBundle` counters (`due=1`, `leaseClaims=0`, `commits=0`, `0/0/0` write deltas); internal `runMonitorTick` skip counters are not exposed through the Lambda-shaped `SqsBatchResponse`.
- Cleanup runs reliably in normal execution, `finally`, and handled `SIGINT`/`SIGTERM`, verifies post-delete absence, and reports `UNVERIFIED_OWNERSHIP` if creation fails ambiguously before confirmation, but **cannot** run after sudden power loss, OS crash, or forced `SIGKILL` / `taskkill /F`.
