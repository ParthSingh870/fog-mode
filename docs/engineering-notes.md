# Fog Mode Engineering Notes

Running log of architectural decisions, spike results, and **"What fought back"** entries.

---

## Phase 0: Repo, Contracts & Spikes (2026-12-17)

### Architecture & Setup Decisions
1. **Pure `shared/` boundary (`shared/types.ts`):** Domain types, passenger transfer presets, and repository port interfaces (`JourneyRepo`, `SnapshotRepo`, `RiskRepo`, `NotificationRepo`, `BudgetRepo`) contain zero Node-only or AWS SDK imports so the same types can power both backend Lambdas and the React frontend.
2. **Gitignore-first privacy policy:** `.gitignore` ignores `.env`, `.env.*` (except `.env.example`), `backend/samples/private/`, `samples/private/`, and `data/raw/`. The three private RailRadar responses (`12367_2026-12-10.json`, `20801_2026-12-10.json`, `12309_2026-12-10.json`) were copied locally into `backend/samples/private/` only after `.gitignore` was verified, and raw payloads are never printed or committed.
3. **Reuse of running local containers:** Verified `dynamodb-practice` (`127.0.0.1:8000`) and `localstack-practice` (`127.0.0.1:4566`) are already active. `docker-compose.yml` is provided for fresh-clone reproducibility, but we avoided `docker compose up` during Phase 0 so existing practice containers and unrelated containers (`hostel-postgres`, `hostel-redis`) remain untouched.
4. **Windows CMD compatibility:** `package.json` scripts use cross-platform `tsx`, `vitest`, and `tsc` invocations without bash-specific syntax.

### Spike Results

#### Spike 1: DynamoDB Local Conditional Write Under Concurrency
- **Status:** Verified in pre-event check (not repeated unnecessarily in Phase 0).
- **Target:** `dynamodb-practice` (`http://127.0.0.1:8000`).
- **Observed Result:** 20 parallel `PutCommand` calls with `ConditionExpression: "attribute_not_exists(pk)"` yielded **1 winner and 19 `ConditionalCheckFailedException` rejections**, validating race-free notification claim and API budget enforcement design for Phase 2.

#### Spike 2: SQS Poller to `monitorTickHandler` (`backend/scripts/spike-sqs.ts`)
- **Status:** Passed (2026-12-17).
- **Target:** `localstack-practice` (`http://127.0.0.1:4566`), temporary queue `fog-phase0-spike-1797492015504` (created and deleted in `finally`).
- **Observed Result:** Sent `MONITOR_TICK` message (`bdb386d7-96dd-4b5f-b014-7deca6e38517`); `pollSqsOnce` received `1` message, passed an `SQSEvent`-shaped payload to `monitorTickHandler`, matched the exact `messageId`, deleted the processed message (`processedCount: 1, failedCount: 0`), and removed the temporary queue.

#### Spike 3: RailRadar Border Normaliser on Real Private Samples (`backend/scripts/spike-normaliser.ts`)
- **Status:** Passed (2026-12-17, 0 live API requests consumed).
- **Files verified:** `12367_2026-12-10.json` (23 halts), `20801_2026-12-10.json` (29 halts), `12309_2026-12-10.json` (7 halts).
- **Observed Result at PNBE (`2026-12-10`):**
  - `12367`: scheduled arrival `16:48:00+05:30`, observed arrival `17:27:48+05:30` (`delayArrival: 37`).
  - `20801`: scheduled departure `17:30:00+05:30`, observed departure `18:08:43+05:30` (`delayArrival: 25` on arrival `17:23:00 -> 17:49:35`).
  - `12309`: scheduled departure `19:30:00+05:30`, observed departure `19:37:50+05:30` (`delayArrival: -3`).
  - Derived PNBE observed connection gap (`20801 departure - 12367 arrival`): **`2455s` (40 min 55 s)**, matching Section 4 of `docs/ROADMAP.md`.

---

### What Fought Back Log

| Timestamp | What broke / surprised us | Why | Fix / Action |
|---|---|---|---|
| 2026-12-17 12:28 IST | Roadmap file was named `docs/ROADMAP.md.md` | Double extension from file save | Renamed to `docs/ROADMAP.md` without altering contents. |
| 2026-12-17 12:46 IST | `npm install` and `spike:sqs` timed out inside sandbox | Standard sandbox blocks outbound registry and host container TCP (`127.0.0.1:4566`) | Ran `npm install` and `npm run spike:sqs` outside sandbox after confirming sandbox failure. |
| 2026-12-17 12:48 IST | Reported `delayArrival` in RailRadar samples differs slightly from ISO timestamp arithmetic (e.g. `12367` at PNBE: `17:27:48 - 16:48:00` = `39m48s` vs `delayArrival: 37`) | Upstream `delayArrival` is rounded/lagged relative to exact observed timestamps | Confirmed Roadmap Rule 5.1.2 ("Timestamps beat delay fields"); `normaliseRailRadarResponse` preserves full `+05:30` ISO timestamps as primary truth and keeps `reportedDelayMinutes` only for display and `DELAY_FIELD_MISMATCH` checks. |
| 2026-12-17 12:53 IST | `npm test` initially included a `describe.runIf(hasPrivateSamples)` block | Public unit tests should not depend on private sample presence | Separated private sample integration tests into `backend/integration/normaliser.private.test.ts` (`npm run test:private` via `vitest.private.config.ts`); `npm test` now runs 100% on synthetic fixtures. Added unit tests in `backend/workers/sqsPoller.test.ts` verifying SQS messages are deleted only on success and failed messages remain for retry. |

---

## Phase 1: Engine and First Real Answer (2026-12-17)

### Architecture & Engine Decisions
1. **Pure deterministic `shared/engine` (`config.ts`, `evaluate.ts`, `messages.ts`):** Zero I/O, zero `Date.now()`, zero database or AWS SDK imports. All calculations preserve second-level floating-point precision until after risk classification; `formatMinutesAndSeconds()` formats text only for display.
2. **Horizon buffer clamping:** `horizonBuffer = clamp(0, 10, 0.05 * minutesUntilEtaA)` so already-arrived trains (`etaA <= now`) receive `0` min horizon buffer rather than a negative buffer.
3. **Explicit `live` vs `retrospective` evaluation mode:**
   - In `live` mode, stale feeds (`age > staleThresholdMinutes`) and already-departed Train B (`etdB` observed with `now >= etdB` and `etaA <= etdB`) return `UNKNOWN` (`STALE_DATA` / `B_DEPARTED_OUTCOME_UNKNOWN`). Only `etdB` observed with `etaA > etdB` yields `MISSED` (negative margin alone yields `CRITICAL`).
   - In `retrospective` mode (used for archived `RECORDED` journeys), the engine evaluates observed timestamps directly without live staleness rejections, while keeping `dataLabel: "RECORDED"` and an explicit retrospective disclaimer.
4. **Naive baseline separation:** `evaluateNaiveAOnly()` compares Train A's best arrival against Train B's scheduled departure strictly for side-by-side comparison; it never overrides the real engine's `NOT_TRACKED_YET` (`scheduled`-only -> `UNKNOWN`) safety rule.
5. **Single-router Lambda + `InMemoryRepo` isolation limitation:** `template.yaml` uses one `FogModeApiFunction` (`dist/lambdas/api.js`) backed by module-scoped `InMemoryRepo` for Phase 1. Under `sam local start-api --warm-containers EAGER`, warm requests share that container's in-memory state; cold invocations or separate Lambda functions do **not** share `InMemoryRepo`. Additionally, the bundled Lambda intentionally excludes `backend/samples/private/` and performs no live RailRadar calls in Phase 1, so `GET /journeys/:id/risk` inside SAM returns `UNKNOWN` (`MISSING_ARRIVAL_A`, `MISSING_DEPARTURE_B`) until Phase 2 wires `DynamoRepo` and Phase 3 wires snapshot ingestion.
   - **Mandatory Phase 2/3 Integration Check:** Once `DynamoRepo` (Phase 2) and snapshot ingestion/tick worker (Phase 3) are implemented, we must re-run `POST /journeys` -> `GET /journeys/:id/risk` under `sam local start-api` (connected to `DynamoDB Local`) to verify cross-container persistence and live/recorded evaluation (no longer `UNKNOWN` from empty container memory).

### Phase 1 Verification Summary
- **`npm run typecheck`:** Passed (`0` errors).
- **`npm test`:** Passed — **7 test files, 53 tests** (34 new `shared/engine/evaluate.test.ts`, 4 `shared/engine/messages.test.ts`, 3 `backend/handlers/api.test.ts`, plus 12 Phase 0 tests).
- **`npm run test:private`:** Passed — **2 test files, 2 tests** (including 10 Dec hero verification).
- **`npm run verify:hero` (10 Dec 2026 `12367 -> 20801 @ PNBE`, `RECORDED`, `retrospective`, `2455s` = 40m 55s):**
  - `25 min`: `WATCH` (`margin: +15.92 min`, naive: `CRITICAL` with `2.20 min` available)
  - `35 min`: `AT_RISK` (`margin: +5.92 min`)
  - `45 min`: `CRITICAL` (`margin: -4.08 min`)
- **`npm run api:dev`:** Verified `GET /health` (`200`), `POST /journeys` (`201`, token hashed via SHA-256), and `GET /journeys/:id/risk` (`200`, `WATCH`, `RECORDED`).
- **`sam local start-api --warm-containers EAGER --port 3000`:** Verified `GET /health` (`200`), `POST /journeys` (`201`), and `GET /journeys/:id/risk` (`200`, honest `UNKNOWN` with `MISSING_ARRIVAL_A`, `MISSING_DEPARTURE_B`).

### Phase 1 "What Fought Back" Entries
| Timestamp | What broke / surprised us | Why | Fix / Action |
|---|---|---|---|
| 2026-12-17 14:21 IST | `messages.test.ts` failed 1 assertion (`'Nazar rakhein'` vs `'nazar rakhein'`) | Case-sensitive substring check on Hinglish sentence tail | Updated assertion to `.toLowerCase().toContain('nazar rakhein')` and re-ran full suite (53/53 passed). |
| 2026-12-17 14:23 IST | `sam` inside sandbox raised `spawn sam ENOENT` then `PermissionError` on `AppData\Roaming\AWS SAM\metadata.json` | Windows `sam.cmd` needs `shell: true` for `spawn`, and sandbox blocks user AppData & Docker daemon pipe | Added `shell: true` and ran `sam local start-api` verification outside sandbox (`BypassSandbox: true`); cleaned up child tree via `taskkill`. |

---

## Phase 2: DynamoDB and Idempotency (2026-12-17)

### Database Design Decisions
1. **Single-table `FogMode` (`PK`, `SK`, `GSI1`, `ttl`):**
   - **Journey:** `PK=JOURNEY#<id>`, `SK=META`, `gsi1pk='DUE'`, `gsi1sk=<nextCheckAtUtc>` (only while `status === 'ACTIVE'`; `stop` and terminal updates `REMOVE gsi1pk, gsi1sk`).
   - **Risk History:** `PK=JOURNEY#<id>`, `SK=RISK#<evaluatedAtUtc>`, filtered by `ttl > nowEpochSeconds` in application code.
   - **Notification:** `PK=JOURNEY#<id>`, `SK=NOTIF#<level>#<episode>`, claimed atomically with `ConditionExpression: attribute_not_exists(PK)`.
   - **Snapshot Cache:** `PK=SNAP#<label>#<trainNumber>#<startDate>`, `SK=LATEST`. Keying by `DataLabel` (`LIVE`, `RECORDED`, `SIMULATED`) prevents replay/synthetic data from contaminating live monitoring. `PutCommand` checks `attribute_not_exists(PK) OR sourceUpdatedAtUtc < :newUpdatedAtUtc` so identical or older snapshots never overwrite newer data, and `sourceUpdatedAt` stays independent of `fetchedAt`.
   - **API Budget:** `PK=BUDGET#<cycleKey>`, `SK=RAILRADAR`. Cycle key (`resolveBudgetCycleKey`) anchors to the provider's observed reset day (`14` from `2027-01-14`) rather than assuming calendar month 1st. `effectiveLimit = max(0, limit - reserveFloor)` is precomputed in TypeScript before the DynamoDB `ConditionExpression`, and zero available budget returns `allowed: false` immediately without writing.
2. **UTC timestamp normalization for DynamoDB comparisons (`backend/repositories/timeUtils.ts`):** All `gsi1sk`, `leaseExpiresAt`, `sourceUpdatedAtUtc`, and `RISK#` keys are normalized via `toUtcIso()` so mixed-offset ISO strings (`+05:30` vs `Z`) sort and compare lexicographically without ambiguity.
3. **Unique lease tokens & strict worker fencing:** `claimLease()` mints a fresh `leaseToken` (`randomUUID()`) per acquisition and does NOT allow the same `leaseOwner` to bypass an active lease. `updateAfterEvaluation()` checks `leaseToken = :leaseToken AND leaseExpiresAt > :nowUtc`, rejecting expired leases even if no new worker has claimed yet, as well as stale workers attempting late overwrites.
4. **Local endpoint safety (`backend/repositories/dynamoClient.ts`):** `resolveSafeLocalDynamoEndpoint()` requires `DYNAMODB_ENDPOINT` to be set and restricted to local/Docker hostnames unless `ALLOW_AWS_CLOUD=true`, preventing accidental connections to real AWS cloud DynamoDB.
5. **Notification recovery & delivery honesty:**
   - DynamoDB `attribute_not_exists(PK)` prevents **multiple workers from claiming and attempting to send** the same `(journeyId, level, episode)` alert concurrently, **not** exactly-once external Telegram delivery (a network timeout after Telegram accepts the HTTP request remains ambiguous).
   - If a worker crashes after `claim()` (`status = 'CLAIMED'`) and before `markSent()`, recovery in Phase 4 transitions stale `CLAIMED` records (`now - createdAt > claimTimeout`) conditionally (`ConditionExpression: #status = :claimed`) to `FAILED` / retryable state or re-claims with an updated retry token before re-attempting delivery.

### Phase 2 Verification Results
- **`npm run typecheck`:** Passed (`0` errors).
- **`npm test` (offline, no Docker/keys/private samples):** Passed — **8 test files, 62 tests** (added 6 tests in `backend/repositories/inMemoryRepo.test.ts`).
- **`npm run test:private`:** Passed — **2 test files, 2 tests**.
- **`npm run ddb:bootstrap` (run twice against `http://127.0.0.1:8000`):** Run 1 `created: true, ttlEnabled: true, gsiVerified: true`; Run 2 `created: false, ttlEnabled: true, gsiVerified: true`.
- **`npm run test:ddb` (isolated temp table `FogMode_test_*`, cleaned up in `afterAll`):** Passed — **1 test file, 6 tests** (`727ms`), verifying:
  - Idempotent bootstrap preserving items
  - Journey persistence across separate repo instances, `GSI1` due queries, ack/stop lifecycle
  - **20 concurrent notification claims:** `1` winner, `19` conditional rejections, `0` unexpected errors (+ distinct journey/episode/escalation not suppressed)
  - **10 concurrent lease claims (including duplicate same-worker identity):** `1` winner, expired lease rejection before re-claim, recovery with new `leaseToken`, stale-worker overwrite rejection
  - **20 concurrent budget increments** (`limit=10, reserveFloor=3` -> `effectiveLimit=7`): `7` allowed, `13` rejected, `used=7`, plus zero-budget rejection
  - Snapshot label isolation, identical/older `sourceUpdatedAt` rejection, app-level TTL expiry, and chronological risk history
- **`verify-api-ddb.ts` (process restart persistence):** `POST /journeys` persisted `jrn_a87ca666128b` in `FogMode`; new `api:dev:ddb` process retrieved it with `200` (`WATCH`, `RECORDED`).
- **`verify-sam-ddb.ts` (`sam local start-api --docker-network sam-practice-network` -> `dynamodb-practice:8000`):** `GET /health` (`storageMode: "dynamodb"`, `apiBudgetCycleKey: "2026-12-14"`), `POST /journeys` persisted `jrn_1b1022b7b270` (`persistedInDynamoFromHost: true`), and `GET /journeys/:id/risk` evaluated stored synthetic `SIMULATED` snapshots to `200` (`level: "WATCH"`, `naiveLevel: "CRITICAL"`, `dataLabel: "SIMULATED"`).

### Phase 2 "What Fought Back" Log
| Timestamp | What broke / surprised us | Why | Fix / Action |
|---|---|---|---|
| 2026-12-17 15:40 IST | `npm run test:private` picked up `dynamoRepo.ddb.test.ts` and failed with `ETIMEDOUT 127.0.0.1:8000` inside sandbox | `vitest.private.config.ts` used `*.test.ts` instead of `*.private.test.ts` | Narrowed `vitest.private.config.ts` to `backend/integration/**/*.private.test.ts` and created `vitest.ddb.config.ts` (`*.ddb.test.ts`). |
| 2026-12-17 16:05 IST | `sam local start-api` returned `500 Cannot do operations on a non-existent table` even though `FogMode` existed on `dynamodb-practice:8000` | `dynamodb-practice` runs without `-sharedDb`, partitioning tables by `(accessKeyId, region)`. Host used `'local'`, while SAM injected a different `AWS_ACCESS_KEY_ID` into the Lambda environment | Updated `createDynamoClients()` in `dynamoClient.ts` to use deterministic `DYNAMODB_LOCAL_ACCESS_KEY_ID ?? 'local'` for local DynamoDB endpoints so host and SAM share the same table namespace. |

---

## Phase 3: Scheduler, Queue, Worker, Adaptive Polling & Budget Sync (2026-12-17)

### Pre-Flight Normaliser Audit & Fix
- **Finding on `20801` (`2026-12-10`, `PNBE`):** Raw sample has `scheduledArrival 17:23:00 -> actualArrival 17:49:35` (`26m 35s`, `delayArrival: 25`) and `scheduledDeparture 17:30:00 -> actualDeparture 18:08:43` (`38m 43s`, `delayDeparture: 41`). Previously `normaliseStop()` collapsed both into `reportedDelayMinutes` preferring `delayArrival` (`25`), causing `evaluate()` to compare Train B's departure timestamp delay (`38m 43s`) against `25` (`13.7 min` false mismatch) instead of `41` (`2.28 min` real difference).
- **Fix:** Added separate `reportedArrivalDelayMinutes` and `reportedDepartureDelayMinutes` on `StationCall` (`shared/types.ts`), mapped both in `backend/services/normaliser.ts` (preserving `reportedDelayMinutes` for backwards compatibility), and updated `shared/engine/evaluate.ts` to check arrival against `reportedArrivalDelayMinutes` and departure against `reportedDepartureDelayMinutes`. Historical connection gap remains `2455s` (`40m 55s`).

### Architecture & Implementation Decisions
1. **Local vs Template Infrastructure Boundary:**
   - **Executed locally:** `dynamodb-practice` (`http://127.0.0.1:8000`, `FogMode` single table), `localstack-practice` (`http://127.0.0.1:4566`, `fog-monitor-dlq`, `fog-monitor` with `maxReceiveCount: 3`, and `fog-monitor-1m` `rate(1 minute)`), polled by `npm run worker` (`aws-local`) or bypassed by `npm run demo:monitor` (`demo` profile, DynamoDB Local only).
   - **Represented in `template.yaml` (deployable in principle, not deployed to AWS):** `FogModeTable` (`PK`/`SK`, `GSI1`, `ttl`), `FogMonitorDLQ`, `FogMonitorQueue`, `FogModeApiFunction`, `FogModeMonitorTickFunction` (SQS trigger + `ReportBatchItemFailures`), `FogMonitorSchedulerRole` (least-privilege `sqs:SendMessage`), and `FogMonitorSchedule`. Local Docker URLs are not hardcoded as production defaults (`DynamoDbEndpoint` and `SqsEndpoint` default to `""`).
2. **Logical Tick Deduplication & Partial Batch Isolation:**
   - LocalStack EventBridge Scheduler expanded `<aws.scheduler.execution-id>` and `<aws.scheduler.scheduled-time>` into real values (e.g. `scheduledAt: "2026-12-17T11:42:00Z"`). `resolveLogicalTick()` still falls back deterministically to `tick_<YYYY-MM-DDTHH:mm>` if template tokens are unexpanded.
   - `TickDedupeRepo` (`PK=JOURNEY#<id>, SK=TICK#<tickId>`, 24 h TTL) + `lastTickScheduledAt` are committed **after** a journey's evaluation, `RiskHistory` write, `NotificationSink` intent claim, and lease-guarded update succeed. If another journey in the same SQS batch fails, `releaseLease()` frees only the failed journey's lease (guarded by `leaseToken`) and `batchItemFailures` triggers SQS retry—so successful siblings are skipped without repeating side effects even after a worker restart.
3. **Snapshot Sharing & Single-Flight Scope:**
   - `SnapshotCoordinator` performs shared `SnapshotRepo` cache lookup (0 provider requests on hit) plus in-process `inFlight` Map single-flight deduplication per `(label, trainNumber, startDate)`.
   - **Important scope note:** In-memory `inFlight` single-flight deduplicates concurrent callers **within one worker process**. Across separate worker processes, shared DynamoDB `SnapshotRepo` cache + journey lease coordination limits duplicate upstream requests.
   - `LiveRailRadarProvider` reserves budget atomically via `BudgetRepo.tryConsume()` **before every real HTTP attempt including retries**, stopping at `reserveFloor` (`150` minimum) and returning `UNKNOWN` + `API_BUDGET_PROTECTED`.
4. **Adaptive Polling & Scenario Isolation:**
   - `shared/engine/polling.ts` uses non-overlapping boundaries (`>180m`: 60m, `60<t<=180`: 30m, `30<=t<=60`: 15m, `15<=t<30`: 10m, `<15m` or `AT_RISK`/`CRITICAL`: 5m), doubles intervals when `usableRemaining / effectiveLimit < 0.25`, and stops completed/`MISSED` journeys.
   - `ScenarioProvider` uses an explicit simulated clock isolated from production polling/freshness rules.
5. **Watchdog & Budget Sync:**
   - `WatchdogRepo` (`WATCHDOG#MONITOR / STATE`) records `lastTickReceivedAt`, `lastWorkerHeartbeatAt`, `lastSuccessfulProcessAt`, and errors. `evaluateWatchdogHealth()` keeps healthy idle workers (`dueCount === 0`, fresh heartbeat & tick) as `healthy_idle` (`stalled: false`), while distinguishing `scheduler_stopped`, `worker_unavailable`, and `worker_failing`.
   - `npm run budget:sync -- --used N --limit N` reconciles provider usage monotonically (`max(existingUsed, syncedUsed)`), rejects stale sync timestamps, and enforces minimum reserve floor `150`.

### Pending Future Work (Recorded Only, Not Implemented)
- **Phase 4:** `MISSED_CONFIRMED` vs `MISSED_ESTIMATED` reason codes; distinct passenger-facing message wording; two fresh confirmations for `WATCH` and `AT_RISK`; immediate escalation for urgent conditions; notification lifecycle & stale `CLAIMED` recovery; one-time Telegram binding code with 15-minute expiry and hash-only storage (never placing the journey secret token in Telegram links); Telegram delivery and acknowledgement.
- **Phase 5:** Revalidated alternatives; weather context only (no unsupported weather-delay claims).
- **Phase 6:** Private recorded historical replay; public synthetic twin; as-of reconstruction without future information; delay-based backtesting; accurate delay field mismatch documentation; no false dense-fog claims.
- **Phase 7:** Mobile-first frontend; replay comparison; visible `LIVE`/`RECORDED`/`SIMULATED` labels.
- **Phase 8:** Failure tests; infrastructure template assertions; documentation; cost estimate; AI tool disclosure; fresh-clone verification; secret scanning.

### Phase 3 Verification Results
- **`npm run typecheck`:** Passed (`0` errors).
- **`npm test` (offline):** Passed — **11 test files, 85 tests** (`polling.test.ts` 12, `snapshotProviders.test.ts` 5, `monitorService.test.ts` 4, `normaliser.test.ts` 7, `evaluate.test.ts` 38, plus Phase 0–2 suites).
- **`npm run test:private`:** Passed — **2 test files, 2 tests** (verified `20801` `PNBE`: arrival `25` vs `26m35s`, departure `41` vs `38m43s`, gap `2455s`).
- **`npm run test:ddb` (isolated temp table):** Passed — **1 test file, 7 tests** (`832ms`).
- **`npm run build:lambdas`:** Built `dist/lambdas/api.js` and `dist/lambdas/monitorTick.js`.
- **`sam validate --lint --region us-east-1`:** Passed (`template.yaml is a valid SAM Template`).
- **`npm run aws:bootstrap` (run twice):** Idempotent creation/verification of `FogMode`, `fog-monitor-dlq`, `fog-monitor` (`maxReceiveCount: 3`), and `fog-monitor-1m` (`rate(1 minute)`).
- **`npm run test:localstack` (isolated temp SQS/DLQ/Scheduler + temp DynamoDB table):** Passed — **1 test file, 3 tests** (`25.64s`): `SAFE -> WATCH -> AT_RISK -> CRITICAL` transitions with worker restarts + duplicate SQS redelivery dedupe; poison message moved to DLQ after 3 receives; EventBridge Scheduler -> SQS delivery verified.
- **`backend/scripts/verify-phase3.ts` (isolated tables):** Verified `demo:monitor --scenario` (`SAFE -> WATCH -> AT_RISK -> CRITICAL`), isolated `budget:sync` (`used=15, limit=500, reserveFloor=150, usableRemaining=335`), scheduler payload expansion, and `worker --once` (`received: 10, processed: 10, failed: 0`, clean shutdown).

### Phase 3 "What Fought Back" Log
| Timestamp | What broke / surprised us | Why | Fix / Action |
|---|---|---|---|
| 2026-12-17 17:08 IST | `monitorService.test.ts` partial retry failed (`j_flaky` had `0` history on immediate retry) and `sqsPoller.test.ts` failed | Aborted `j_flaky` held an active 45s lease blocking immediate SQS retry; `sqsPoller.test.ts` called `monitorTickHandler(event)` with no callback which fell through to DynamoDB | Added `releaseLease(journeyId, leaseToken)` guarded by `leaseToken` on failure in `monitorService.ts`, and passed `() => {}` callback in `sqsPoller.test.ts` (85/85 passed). |
| 2026-12-17 17:22 IST | DLQ test saw empty DLQ immediately after 3rd `pollSqsOnce` | SQS `maxReceiveCount: 3` triggers redrive to DLQ on the subsequent receive evaluation after `ApproximateReceiveCount` reaches 3 | Added 4th poll check (`receivedCount === 0`) to trigger SQS redrive before asserting DLQ delivery (3/3 passed). |

### Phase 3 Targeted Correctness Audit (2026-12-17)
1. **Persistent LocalStack Scheduler Paused (`scripts/scheduler-control.ts`):**
   - Added `npm run scheduler:pause`, `npm run scheduler:resume`, and `npm run scheduler:status` (LocalStack-only endpoint guard).
   - Paused `fog-monitor-1m` (`State: DISABLED`, `ScheduleExpression: rate(1 minute)`, target `fog-monitor` preserved); observed queue depths without purging: `fog-monitor = 23`, `fog-monitor-dlq = 0`.
2. **Tick Identity Hardening (`backend/services/monitorService.ts`):**
   - **Audit fix:** `resolveLogicalTick()` now **always** derives `tick_<YYYY-MM-DDTHH:mm>` from `scheduledAt` whenever `scheduledAt` is valid, ignoring per-execution scheduler UUIDs (`tickId`), so different SQS `MessageId`s, different EventBridge execution UUIDs with the same `scheduledAt`, and delayed redeliveries in a later minute all map to the identical deduplication key.
   - Missing or invalid `scheduledAt` **never** falls back to processing wall-clock time (`nowIso`); it uses immutable SQS `SentTimestamp` when available or throws `InvalidMonitorTickError` (moving poison ticks to `batchItemFailures` -> DLQ).
3. **Crash Consistency Hardening:**
   - Added deterministic `tickId`/`tickScheduledAt` support to `RiskHistoryEntry` (`SK = RISK#<tickScheduledAtUtc>` with `ConditionExpression: attribute_not_exists(PK)` treating `ConditionalCheckFailedException` as an idempotent retry no-op in both `DynamoRiskRepo` and `InMemoryRiskRepo`).
   - Added `journey.lastProcessedTickId === tick.tickId` check alongside `ticks.hasProcessedTick` so even a crash between `updateAfterEvaluation` and `markTickProcessed` never duplicates work on retry.
   - Verified mid-tick crash scenarios (after lease acquisition, after `RiskHistory` write, after `NotificationRepo.claim`, before `updateAfterEvaluation`, and before `markTickProcessed`/SQS delete) produce **0 duplicate `RiskHistory` entries** and **0 duplicate `NotificationRepo` claims**.
   - **Remaining limitation:** If a worker crashes after committing `RiskHistory` (for `tick T`) and before `updateAfterEvaluation`, a retry completes `updateAfterEvaluation` idempotently; if an unrelated downstream write were permanently unreachable, the message moves to `fog-monitor-dlq` after 3 receives for operator inspection.
4. **Real Worker OS Process Restart (`backend/scripts/audit-phase3-processes.ts`):**
   - Spawned real `sqsWorker` process 1 against an isolated temp DynamoDB table + temp SQS queue -> evaluated `12367 -> 20801 @ PNBE` (`WATCH`, `tick_2026-12-10T11:57`).
   - Stopped ONLY Worker 1 -> spawned real `sqsWorker` process 2 -> confirmed persisted state -> sent duplicate logical tick (new execution UUID + new SQS `MessageId`) -> Worker 2 consumed and deleted it with **`riskHistoryCountAfterRedelivery: 1`** and **`notificationIntentsAfterRedelivery: 1`**.
   - **What fought back:** Killing Worker 1 abruptly with `taskkill` during a 10s SQS long-poll left a closing socket on LocalStack that briefly held the next message inflight (`VisibilityTimeout: 30s`); made `SQS_WAIT_SECONDS` configurable (`1s` in restart verification) and waited for socket close before starting Worker 2.
5. **Cross-Process Snapshot Cache Test (`backend/scripts/audit-phase3-processes.ts`):**
   - Spawned `procA` and `procB` concurrently on cold cache (`99501`, `SIMULATED`) -> **both** called the counting fake provider (`totalCountingProviderCallsAcross3Processes: 2`), empirically proving `SnapshotCoordinator.inFlight` single-flight dedupe is **per-process only**.
   - Sequential `procC` hit the shared DynamoDB cache (`origin: "cache"`, `0` provider calls). Cross-process distributed locking was intentionally omitted to avoid extra dependencies (Redis).
6. **Watchdog, Budget & Safety Verification:**
   - Verified all 6 watchdog conditions (`healthy_active`, `healthy_idle`, `scheduler_stopped`, `worker_unavailable`, `worker_failing`, and recovery to `healthy_idle` after `recordTickSuccess`).
   - Verified pre-sync defaults (`providerLimit=500, reserveFloor=150, usableRemaining=350`), zero-clamping (`used=410 -> usableRemaining=0`, never negative), and day-14 billing cycle boundaries (`2026-12-13 -> 2026-11-14`, `2026-12-14 -> 2026-12-14`, `2027-01-13 -> 2026-12-14`, `2027-01-14 -> 2027-01-14`).
   - Post-final-edit suite results: `npm run typecheck` (`0` errors), `npm test` (`11` files, **`89`** tests), `npm run test:private` (`2` files, **`2`** tests), `npm run test:ddb` (`1` file, **`7`** tests), `npm run test:localstack` (`1` file, **`3`** tests) = **`101` total passing tests**, `sam validate --lint --region us-east-1` valid, `fog-monitor-1m` confirmed `DISABLED`, and repo/artifact safety scan clean.

### Controlled Live Smoke Runner (Prompt 1B, 2026-12-17)
- Added `backend/services/liveSmoke.ts` + `scripts/live-smoke.ts` (`npm run live:smoke -- --max-requests 4`).
- Uses `LiveRailRadarProvider` (`retryOn429: false` so HTTP `401`/`403`/`429` stop immediately), `normaliseRailRadarResponse()`, `evaluate()`, `buildExplanation()`, and DynamoDB `DynamoBudgetRepo`.
- Enforces strict preconditions before any network attempt: rejects missing/placeholder `RAILRADAR_API_KEY`, unsynchronized budget (`!isSynced`), reserve floor `< 150`, or `usableRemaining <= 0`.
- `CappedBudgetRepo` enforces an absolute ceiling of `4` upstream HTTP attempts (including retries) while atomically reserving every attempt in DynamoDB.
- Resolves default departure dates in `Asia/Kolkata` (`+05:30`) with optional `--date`, `--dateA`, `--dateB` overrides, and prints a redacted summary without keys, headers, or raw responses.
- Verified with 9 offline mocked unit tests in `backend/services/liveSmoke.test.ts` (98/98 total public offline tests passing); **not** executed against the real RailRadar API by the agent.

### Manual Live Smoke Verification & Post-Arrival Edge-Case Fix (2026-12-17)
- **Manual live verification executed by human (`npm run live:smoke -- --max-requests 4`):**
  - Journey: `12367 -> 20801` at `PNBE` on `2026-12-17` (`25 min` transfer).
  - Upstream attempts consumed: **2** real RailRadar requests (`12367` + `20801`).
  - Budget impact: internal usage increased from **15 to 17**; usable remaining decreased from **335 to 333** (`reserveFloor: 150`); estimated provider remaining quota **483/500**.
- **Edge case discovered in live output:**
  - `12367` observed arrival: `17:08:19 IST`; `20801` predicted departure: `18:26:00 IST`; evaluation time: `18:12:27 IST`.
  - Connection gap (`etdB - etaA`) was `77m 41s`, elapsed since arrival (`now - etaA`) was `64m 08s`, and remaining time until departure (`etdB - now`) was **`13m 33s`**.
  - Before fix: engine only scored `gapPessimisticMargin = 49m 41s` -> **`SAFE`**, and explanation misleadingly reported `"You have 77 min 41 s; you need 25 min. Connection looks comfortable right now."`
- **Correction implemented:**
  - Added separate `connectionGapMinutes`, `timeUntilDepartureMinutes`, `elapsedSinceArrivalMinutes`, `transferState` (`BEFORE_ARRIVAL | ARRIVED_PROGRESS_UNKNOWN | TRANSFER_CONFIRMED | CONNECTING_DEPARTED`), and `TRANSFER_PROGRESS_UNKNOWN` reason code (`shared/types.ts`, `shared/engine/evaluate.ts`).
  - When `mode === 'live'` and Train A has arrived (`ARRIVED_PROGRESS_UNKNOWN`), `evaluate()` takes `worstRiskLevel(classifyMargin(gapPessimisticMargin), classifyMargin(timeUntilDeparture - totalBuffer))`—downgrading the `13m 33s` (`10m 33s` pessimistic) live smoke case from `SAFE` to **`WATCH`** (`TRANSFER_PROGRESS_UNKNOWN`), while keeping `mode === 'retrospective'` (10 Dec hero `2455s`: `25->WATCH`, `35->AT_RISK`, `45->CRITICAL`) unchanged.
  - Negative `timeUntilDepartureMinutes` without observed departure confirmation never produces `MISSED` (returns `CRITICAL` within `staleThreshold`, or `UNKNOWN / EXPIRED_PREDICTION` beyond it).
  - Updated `buildExplanation()` (`shared/engine/messages.ts`) so post-arrival live guidance in English & Hinglish reports arrival time, expected departure time, and remaining time (`13 min 33 s`), never claiming the original `77 min 41 s` connection gap is still available.
  - Updated `backend/services/liveSmoke.ts` summary to report `connectionGap`, `elapsedSinceArrival`, `timeUntilDeparture`, `transferState`, and both `en`/`hinglish` explanations.
- **Post-fix verification:** `npm run typecheck` (`0` errors), `npm test` (`12` files, **`105`** tests), `npm run test:private` (`2` files, **`2`** tests), `npm run test:ddb` (`1` file, **`7`** tests), `npm run test:localstack` (`1` file, **`3`** tests) = **`117` passing tests**, `npm run build:lambdas` built, `sam validate --lint --region us-east-1` valid, `fog-monitor-1m` confirmed `DISABLED`.

### Phase 3.1 — Independent Audit Fixes & Correctness Hardening (2026-12-17 IST)
- **Fix A — AWS Lambda Handler Signature (`backend/handlers/monitorTick.ts`, `backend/workers/sqsWorker.ts`, `template.yaml`):**
  - **Root cause:** `monitorTickHandler(event, callbackOrDeps)` treated its 2nd parameter (where AWS Lambda injects the runtime `Context` object) as injected `MonitorTickDeps`, failing valid SQS batches into `batchItemFailures`; it also re-created default dependencies inside the per-record loop.
  - **Fix:** Separated `createMonitorTickHandler(callbackOrDeps)` for local workers/tests from the strict AWS Lambda entrypoint `monitorTickHandler(event, _context)` which never interprets `_context` as dependencies and lazily caches default runtime dependencies once across warm batches (returning early on empty `Records`).
  - **Additional runtime discovery (`sam local invoke` at `2026-12-17 19:14 IST`):** Running rebuilt bundles inside SAM local Docker returned `Cannot do operations on a non-existent table` because `template.yaml` resolved `DYNAMODB_TABLE_NAME: !Ref FogModeTable` to `"FogModeTable"` rather than the overridden parameter value. Changed `DYNAMODB_TABLE_NAME: !Ref TableName`, re-validated with `sam validate --lint`, and re-verified both `FogModeMonitorTickFunction` (`batchItemFailures: []`) and `FogModeApiFunction` (`200 OK`) against an isolated temporary DynamoDB table over `sam-practice-network`.
- **Fix B & Atomic Notification Intent (`backend/services/monitorService.ts`, `backend/repositories/dynamoRepo.ts`, `backend/repositories/inMemoryRepo.ts`, `shared/types.ts`):**
  - **Root cause:** `runMonitorTick()` captured `nowIso` once at tick start and reused it across slow provider calls and final lease validation; `NotificationSink.recordIntent()` also ran after `updateAfterEvaluation()`, creating a crash window between state commit and intent persistence.
  - **Fix:** Sample fresh `nowIso` at lease acquisition (`acquireIso`), post-fetch evaluation (`evalNowIso`), and final commit (`commitNowIso`), abandoning expired leases before any write. Replaced split writes with atomic lease-fenced `commitTickEvaluation()` (`TransactWriteCommand` across `Journey` Update conditioned on `leaseToken` + `leaseExpiresAt > commitNowUtc`, `RiskHistory` Put, `TickDedupe` Put, and durable `NotificationRecord` `CLAIMED` Put). If a pre-existing `NotificationRecord` causes `CancellationReasons[3] === 'ConditionalCheckFailed'` while `Journey` & core conditions succeed, retries the 3-item core transaction cleanly without losing future monitoring or duplicating alerts.
- **Fix C — Snapshot TTL & Monotonicity (`backend/services/snapshotProviders.ts`, `backend/repositories/dynamoRepo.ts`, `backend/repositories/inMemoryRepo.ts`):**
  - **Root cause:** `SnapshotCoordinator.fetchAndCache()` ignored `SnapshotRepo.put()` returning `false` and returned the rejected snapshot directly; expired TTL items also needed protection against older `sourceUpdatedAt` overwrites.
  - **Fix:** `DynamoSnapshotRepo.put()` and `InMemorySnapshotRepo.put()` reject missing/invalid `sourceUpdatedAt`, reject older `sourceUpdatedAt` even when an existing item's TTL has expired, and only allow equal `sourceUpdatedAt` overwrites when cache TTL has expired (`sourceUpdatedAtUtc = :newUpdatedAtUtc AND attribute_exists(#ttl) AND #ttl <= :nowEpoch`) without altering `sourceUpdatedAt`. When `put()` returns `false`, `SnapshotCoordinator` performs a `ConsistentRead` `get()` and returns `{ snapshot: null, origin: 'missing' }` if no trustworthy non-expired snapshot exists.
- **Fix D — Source Freshness & Event Time Consistency (`backend/services/normaliser.ts`, `shared/engine/evaluate.ts`, `shared/engine/config.ts`, `shared/engine/messages.ts`):**
  - **Root cause:** Missing `lastUpdatedAt` fell back to `fetchedAt`, and negative snapshot age clamped to `0` masked future `sourceUpdatedAt` or impossible future `observed` timestamps.
  - **Fix:** Removed `fetchedAt` fallback in `normaliseRailRadarResponse()` (`sourceUpdatedAt` stays `undefined` when missing/invalid). In `mode === 'live'`, `evaluate()` returns `UNKNOWN` with `MISSING_SOURCE_FRESHNESS` (`stale: true`), `FUTURE_SOURCE_TIMESTAMP` (`stale: true`) beyond configurable `maxFutureClockSkewMinutes: 2`, and `INVALID_FUTURE_OBSERVED_EVENT` when an `observed` arrival/departure lies more than 2 minutes past `now`, while preserving retrospective historical evaluation and future `predicted` times.
  - **Existing fixture discovery:** Enforcing future timestamp guards surfaced 10 Phase 1/3 engine tests and 1 LocalStack E2E fixture where synthetic future times were mislabeled `observed` or `sourceUpdatedAt` exceeded `now`; corrected those synthetic test fixtures cleanly to match physical causality (`predicted` for future departures / `retrospective` for pure mathematical 0-buffer boundaries).
- **Fix E — Strict Data Source Isolation (`backend/services/journeyService.ts`, `backend/services/monitorService.ts`, `backend/handlers/api.ts`, `template.yaml`, `shared/engine/evaluate.ts`):**
  - Added explicit `journey.dataMode` (`LIVE | RECORDED | SIMULATED`, default `LIVE`), removed `FOGMODE_ALLOW_SIMULATED_FALLBACK: 'true'` from `template.yaml` and default `allowLocalRecordedFallback: true` from `journeyService.ts`, enforced strict `journey.dataMode === coordinator.providerLabel` parity and `trainA.label === trainB.label` (`MIXED_DATA_LABELS` / `DATA_MODE_MISMATCH`), blocked private local samples / non-`LIVE` modes in `FOGMODE_PROFILE=prod`, and documented legacy journey compatibility: pre-3.1 journeys without `dataMode` retain read-only non-live compatibility matching `lastRisk?.dataLabel` in non-prod and **never** silently reinterpret as `LIVE` or trigger real RailRadar calls.
- **Fix F — Production AWS Client Config (`backend/repositories/dynamoClient.ts`, `backend/handlers/api.ts`, `template.yaml`):**
  - Distinguished `local` mode (fail-closed local endpoint allowlist + deterministic `'local'` credential namespace shared across host and SAM Docker) from `aws-prod` mode (`FOGMODE_PROFILE=prod` requiring `ALLOW_AWS_CLOUD=true`, empty endpoint for default AWS SDK resolution or `https://` non-local endpoint, `credentials: undefined` for IAM role auth, and rejection of local dummy credentials).
- **Fix G — Worker & Lambda Provider Parity (`backend/services/providerFactory.ts`, `backend/workers/sqsWorker.ts`, `backend/handlers/monitorTick.ts`):**
  - Extracted shared `resolveSnapshotProvider()` enforcing explicit opt-in (`FOGMODE_ENABLE_LIVE_RAILRADAR=true`), non-placeholder `RAILRADAR_API_KEY`, synchronized budget (`isSynced`), fail-closed unknown mode errors, and prohibition of `recorded`/`simulated` in `prod`. Keeps live monitoring disabled by default locally.
- **Fix H — Complete API Budget & Response Validation (`backend/services/snapshotProviders.ts`, `backend/repositories/dynamoRepo.ts`, `backend/repositories/inMemoryRepo.ts`, `backend/services/liveSmoke.ts`):**
  - Applied `{ requireSynced: true }` + minimum `150` reserve floor atomically in `DynamoBudgetRepo.tryConsume()` (`isSynced = :trueVal AND #reserveFloor >= :minReserve AND #used < effectiveLimit`) alongside `effectiveLimit` stored during `syncFromProvider()`, kept `AbortController` armed through `await response.json()`, wrapped schema validation errors without leaking secrets/raw bodies, and asserted normalized `trainNumber` & `startDate` match requested parameters before caching.
- **Mandatory Phase 4 Requirement Recorded (Do Not Implement Yet):**
  - **MISSED_CONFIRMATION SAFETY:** Phase 4 must distinguish `MISSED_CONFIRMED` (observed/confirmed facts) from `MISSED_ESTIMATED`; a predicted arrival after an observed connecting departure must never be presented as an observed missed connection; an estimated missed outcome must not permanently resolve the journey (`RESOLVED_MISSED`) without sufficient evidence; and alert acknowledgement must never imply physical transfer completion. Also pending for Phase 4: full `decide()` policy (2 fresh confirmations for `WATCH`/`AT_RISK`, urgent immediate escalation), notification delivery/recovery, 15-min hash-only one-time Telegram binding codes without exposing secret journey tokens, acknowledge/stop endpoints, and Telegram delivery without claiming exactly-once delivery.

### Phase 3.2 — Final Targeted Corrections & Demo Verification (2026-12-17 IST)
- **Fix 1 — Broken Main Demo (`backend/workers/demoScenario.ts`, `backend/workers/demoMonitor.ts`):**
  - **Root cause:** `demoMonitor.ts` created its scenario journey without `dataMode: 'SIMULATED'` (defaulting to `LIVE`, failing `isJourneyCompatibleWithProvider()`) and marked future Train B departures `observed` while shifting Train A's observed arrival across frames (`INVALID_FUTURE_OBSERVED_EVENT`).
  - **Fix:** Extracted shared `createDemoScenarioFrames()` & `runDemoScenario()` into `backend/workers/demoScenario.ts` with immutable observed arrival (`16:50:00`), `predicted` future departures (`17:53`, `17:44`, `17:21`, `17:12`), causal `sourceUpdatedAt === fetchedAt === simulatedNow`, and explicit `dataMode: 'SIMULATED'`. `demoMonitor.ts --scenario` now automatically targets an isolated temporary DynamoDB table (or `--storage memory`), cleans up after itself, verifies `SAFE -> WATCH -> AT_RISK -> CRITICAL` (`SIMULATED`) progression + persisted `RiskHistory`, and exits non-zero on mismatch.
- **Fix 2 — Expired Lease During Transaction Retry (`backend/repositories/dynamoRepo.ts`, `backend/repositories/inMemoryRepo.ts`, `shared/types.ts`):**
  - **Root cause:** `DynamoJourneyRepo.commitTickEvaluation()` reused `baseItems` (with the first attempt's `:commitNowUtc`) when retrying the 3-item fallback transaction after a pre-existing `NOTIFICATION` conflict, and did not re-check `#status = :activeStatus`.
  - **Fix:** Added `resolveCommitNowIso?: () => string` on `CommitTickEvaluationParams` and `buildCoreItems(attemptNowIso, intentStatus)` so every explicit transaction attempt (including 3-item fallback retry) samples fresh wall-clock time right before `TransactWriteCommand`, updates `:commitNowUtc`, and enforces `#status = :activeStatus AND leaseToken = :leaseToken AND leaseExpiresAt > :commitNowUtc`.
  - **Timing & SDK Retry Limitation Documented:** DynamoDB `ConditionExpression` compares against the application-supplied `:commitNowUtc` timestamp (DynamoDB has no server-side `NOW()` function); additionally, `@aws-sdk/lib-dynamodb` defaults to `maxAttempts: 3` (`standard` retry mode) for transient 5xx/throttling/network errors using the built command payload. A transient network stall between client serialization and DynamoDB execution is bounded by the `45s` lease duration and SQS visibility/redelivery.
- **Fix 3 — Notification History Semantics (`shared/types.ts`, `backend/services/monitorService.ts`, `backend/repositories/dynamoRepo.ts`, `backend/repositories/inMemoryRepo.ts`):**
  - Defined `RiskHistoryEntry.notified` strictly as confirmed external delivery (`false` throughout Phase 3/3.2) alongside explicit fields `alertDecision` (`'NONE' | 'INTENT_TRIGGERED'`), `notificationIntentRequested`, `notificationIntentStatus` (`'NONE' | 'PERSISTED_CLAIMED' | 'ALREADY_EXISTS' | 'FAILED'`), and `delivered: false`. Fallback 3-item retries rebuild `RiskHistoryEntry` with `notificationIntentStatus: 'ALREADY_EXISTS'` and `notified: false`.
- **Fix 4 & Fix 7 — Future Timestamp Cache Poisoning Recovery & Snapshot Repo Parity (`backend/repositories/inMemoryRepo.ts`, `backend/repositories/dynamoRepo.ts`, `backend/services/snapshotProviders.ts`):**
  - Enforced `ENGINE_CONFIG.maxFutureClockSkewMinutes` (`2` min) before persisting `LIVE` snapshots (`sourceUpdatedAt` missing, malformed, or `> now + 2m` rejected; `RECORDED`/`SIMULATED` scenario clocks preserved).
  - Enabled conditional cache recovery without table reset (`sourceUpdatedAtUtc > :maxAllowedFutureUtc` in DynamoDB & `InMemorySnapshotRepo`, plus ignoring poisoned future cache hits in `SnapshotCoordinator.getOrFetch()`).
  - Unified equal-timestamp expired-TTL behavior: both `InMemorySnapshotRepo` and `DynamoSnapshotRepo` (via conditional `UpdateCommand` `SET #ttl = :newTtl` when `PutCommand` fails condition) refresh **only** `ttl` without overwriting stored `snapshot` or `fetchedAt`, and `SnapshotCoordinator` reads back via `ConsistentRead` so authoritative stored data is always returned.
- **Fix 5 & Fix 6 — Verification Scripts, SAM Template & Config:**
  - Updated `verify-api-ddb.ts`, `verify-sam-ddb.ts`, `audit-phase3-processes.ts`, `verify-phase3.ts`, and `verify-hero-10dec.ts` to use explicit `dataMode`, valid `predicted` future departures, isolated temporary tables/queues (never `FogMode` or `fog-monitor`), and non-zero exit codes on mismatched assertions.
  - Updated `template.yaml` defaults (`FogModeProfile: demo`, `FogModeProvider: simulated`, `EnableLiveRailRadar: 'false'`, `AllowAwsCloud: 'false'`), wired `FOGMODE_ENABLE_LIVE_RAILRADAR`, documented secure production `RAILRADAR_API_KEY` injection via SSM/Secrets Manager/`NoEcho` `RailRadarApiKey` param, added explicit `dynamodb:ConditionCheckItem` for `TransactWriteItems`, and updated `.env.example`.

### Phase 4A — Intelligent Alert Policy, Outbox & Lifecycle (2026-12-17 IST)
- **Pure Alert Policy (`shared/engine/policy.ts`, `shared/engine/policyConfig.ts`):**
  - Separated `evaluate()` (current risk level) from `decide()` (when to notify, episode tracking, cooldowns, reminders, recovery, and deadline expiry `COMPLETED_OUTCOME_UNKNOWN`).
  - **Bug caught during test execution (`2026-12-17 22:38 IST`):** Initial journey state begins at `confirmedLevel = 'UNKNOWN'`. On Step 0 (`UNKNOWN -> SAFE`), block `6` (`evalSev > confSev`) accidentally evaluated `nextWatchCount` (`0 -> 1`) without advancing `confirmedLevel = 'SAFE'`, causing the first `WATCH` tick afterward to fire prematurely on count `2`. Fixed by explicitly handling `prev.confirmedLevel === 'UNKNOWN' && ev.level === 'SAFE'` -> `'INITIAL_BASELINE_SAFE'` and gating `nextWatchCount` strictly on `WATCH`/`AT_RISK`.
- **MISSED_CONFIRMED vs MISSED_ESTIMATED (`shared/engine/evaluate.ts`, `shared/engine/messages.ts`, `shared/engine/polling.ts`):**
  - `MISSED_OBSERVED` split into `MISSED_CONFIRMED` (observed A > observed B strictly -> closes as `RESOLVED_MISSED_CONFIRMED`) and `MISSED_ESTIMATED` (observed B + fresh trustworthy predicted/derived A strictly > B -> cautious English/Hinglish wording, keeps journey `ACTIVE`). Equal `observed` timestamps (`etaA === etdB`) return `UNKNOWN` (`B_DEPARTED_OUTCOME_UNKNOWN`). Newer disproving evidence emits `ESTIMATED_MISSED_CLEARED`.
- **Transactional Outbox & Sparse GSI1 (`backend/services/outboxService.ts`, `backend/workers/outboxWorker.ts`, `backend/repositories/dynamoRepo.ts`):**
  - Outbox items use `schemaVersion: 2`, `gsi1pk = 'OUTBOX_PENDING'`, and `gsi1sk = '<nextAttemptAtUtc>#<createdAtUtc>#<outboxKey>'`.
  - **Bug caught during real DynamoDB integration testing:** `DynamoNotificationRepo.claim()` omitted `gsi1pk`/`gsi1sk` on standalone `PENDING` v2 inserts (`buildNotifPutItem()` in `commitTickEvaluation()` attached them, but standalone `claim()` did not). Updated `DynamoNotificationRepo.claim()` to populate `gsi1pk`/`gsi1sk` consistently whenever `schemaVersion === 2` and status is `PENDING | FAILED | CLAIMED`.
  - Queries use inclusive upper bound `${toUtcIso(nowUtcIso)}~`, claimed items advance `gsi1sk` to `claimExpiresAtUtc` so in-flight items never starve waiting notifications, terminal `SENT`/`SUPPRESSED`/`PERMANENT_FAILED` remove `gsi1pk`/`gsi1sk`, and legacy Phase 3 `NOTIF#` records without `schemaVersion: 2` are safely ignored.
  - Independent `npm run worker:outbox` discovers crash-stranded `PENDING` records even when zero journeys are due or after a journey closes.
- **Authoritative `SK=ACK` & Race Fencing (`backend/repositories/dynamoRepo.ts`, `backend/services/monitorService.ts`):**
  - Stored acknowledgements separately at `PK=JOURNEY#<id>, SK=ACK` with `ackVersion` (`ConditionCheck` in `commitTickEvaluation`). Concurrent `ACK` updates arriving mid-evaluation trigger `ACK_VERSION_CONFLICT`, forcing re-read of `SK=ACK` and re-evaluation of `decide()` within the active lease (up to 3 retries).
- **Protected API & Queue Purge Helper (`backend/services/authService.ts`, `backend/services/journeyService.ts`, `backend/handlers/api.ts`, `backend/dev/apiServer.ts`, `scripts/purge-local-queue.ts`):**
  - Added header-only constant-time SHA-256 verification (`Authorization: Bearer` / `X-Journey-Token`), rejecting `?token=` query params with `401`. Added `POST /journeys/:id/acknowledge`, `POST /journeys/:id/stop`, `GET /journeys/:id/notifications`, and fixed `apiServer.ts` to forward `queryStringParameters`.
  - Implemented `npm run queue:purge -- --yes` with strict `aws-local`, local `SQS_ENDPOINT`, `--yes`, and exact `fog-monitor` validation (never runs automatically and never touches DLQ).
- **Deferred Scope (Phase 4B):** External Telegram delivery, Telegram bot linking (`POST /telegram/bind`), Open-Meteo weather context, alternative train search, and frontend dashboard UI.

### Phase 4B — Telegram Bot Delivery, Binding & Long Polling (2026-12-17 IST)
- **Safe Bot Configuration (`backend/services/telegramConfig.ts`):**
  - Reads `TELEGRAM_BOT_TOKEN` & `TELEGRAM_BOT_USERNAME` from root `.env` (`node --env-file-if-exists=.env`), keeps offline/demo mode optional (`enabled: false` when token unset), validates HTTPS (or localhost in tests), and strips tokens/chat IDs/binding codes/bearer headers via `redactTelegramSecrets()`.
- **Cryptographic Single-Use 15m Binding (`backend/services/journeyService.ts`, `backend/repositories/dynamoRepo.ts`):**
  - `POST /journeys` and `POST /journeys/:id/telegram/link` mint 18-byte base64url binding codes, store **only** `sha256` hashes at `PK = TG_BIND#<codeHash>, SK = META` with 15-minute `expiresAt` and `ttl`, and consume codes atomically via DynamoDB `UpdateCommand` (`attribute_exists(PK) AND #status = :active AND expiresAt > :nowUtc`) so concurrent `/start` attempts yield at most 1 winner. Maintains per-chat index `PK = TG_CHAT#<chatId>, SK = JOURNEY#<journeyId>` for safe multi-journey `/status` and `/stop`.
- **Independent Dual-Channel Outbox (`backend/services/monitorService.ts`, `backend/services/notificationSink.ts`, `backend/services/outboxService.ts`):**
  - When `journey.telegramChatId` is bound, `commitTickEvaluation()` atomically enqueues both `DASHBOARD` (`<notificationKey>`) and `TELEGRAM` (`TG:<notificationKey>`) v2 outbox items in one DynamoDB transaction (`notificationIntents[]`). `RoutingOutboxSink` routes `DASHBOARD` -> `DashboardSink` and `TELEGRAM` -> `TelegramOutboxSink`, so Dashboard delivery never suppresses Telegram delivery and Telegram failures never break monitoring or Dashboard delivery.
  - Telegram `RECOVERY` alerts check for prior `'SENT'` `TELEGRAM` delivery in the same episode before sending.
- **Long Polling, Inline "Got it" & Error Backoff (`backend/services/telegramClient.ts`, `backend/services/telegramPollerService.ts`, `backend/workers/telegramWorker.ts`):**
  - `pollTelegramOnce()` uses persistent monotonic `PK = TELEGRAM_POLLER, SK = OFFSET` and 24h `TELEGRAM_UPDATE#<updateId>` dedupe keys.
  - Inline `"Got it"` callback data (`ack:<journeyId>:<episode>:<level>`) checks `journey.telegramChatId === chatId` ownership, records authoritative `SK = ACK`, updates keyboard markup to `Acknowledged ✓`, keeps monitoring `ACTIVE`, and leaves `MISSED_CONFIRMED` & higher-severity alerts eligible.
  - `TelegramApiError` honors Telegram `429 retry_after` (`RetryAfterDeliveryError`), uses bounded retries on 5xx/timeouts, and fails `403` blocked bots or `400` bad chats immediately (`NonRetryableDeliveryError` -> `PERMANENT_FAILED`) without affecting Dashboard delivery.
- **Manual Verification Prep (`scripts/verify-telegram-manual.ts`):** Added `npm run telegram:verify` (`prepare`, `wait-bind`, `send-critical`, `verify-ack`, `cleanup`) targeting an isolated `FogMode_tg_manual` table only (zero live sends executed before explicit user run).
  - **Manual `verify-ack` Timing Observation:** During live manual verification, the first `verify-ack` attempt timed out for an unconfirmed reason; the second attempt succeeded when `verify-ack` was started before pressing `"Got it"`. No confirmed root cause is claimed.
- **Phase 4B Targeted Clock & CLI Fix (`2026-12-17 23:45 IST`):**
  - **Failure discovered during manual testing:** Running `scripts/verify-telegram-manual.ts prepare` at `2026-12-17T18:11:04.227Z` (`23:41:04 IST`) issued an already-expired link (`expiresAt: 2026-12-17T11:35:00.000Z`, 6h36m in the past), and `npm run telegram:verify -- ...` in PowerShell stripped `--` (causing `npm 10.9.2` to swallow `--flag` options while `cmd.exe` passed them).
  - **Root cause:** `verify-telegram-manual.ts` passed fixed scenario timestamp `'2026-12-17T16:50:00+05:30'` as `nowIso` into `createJourney()`, `createTelegramBindingLink()`, lease validation, and outbox/ACK timestamps instead of real wall-clock time; `verify-ack` also bundled a live `MISSED_CONFIRMED` send cleanly without gating.
  - **Fix:** Separated real wall-clock time (binding creation/15m expiry, consumption, poll timeouts, leases, commits, outbox, ACK) from relative `SIMULATED` railway offsets resolved in `Asia/Kolkata` across IST midnight rollover. Added `TelegramRepo.invalidateBindingCode()` (`REVOKED` status) so re-running `prepare` revokes any earlier outstanding session binding code. Made `verify-ack` send `0` extra alert messages (verifying Got it ACK, duplicate tick skip, repeat `CRITICAL` suppression, and dry-check `MISSED_CONFIRMED` policy eligibility), with explicit optional `send-missed` if a live 2nd message is desired. Exported `parseManualVerifyArgs`/`runManualVerifyCommand` (`--dry-run`) and documented direct Windows CMD Node commands.
- **Phase 4B Real E2E Copy, Timeline & Cleanup Fixes (`2026-12-18 00:20 IST`):**
  - **Findings from first live Telegram E2E run:**
    1. `MISSED_CONFIRMED` wording previously formatted `"You have -4 min; you need 25 min. Connecting train has already departed after your confirmed arrival."` — inverted chronology and negative available duration. Fixed `buildExplanation()` & `actionLine()` (`shared/engine/messages.ts`) to compute exact positive `missedBy = etaA - etdB` (`4 min`, `13 min 30 s`, midnight/cross-date safe) and output `"Your connecting train B departed S at HH:mm, X before your incoming train A arrived at HH:mm"` (+ matching Hinglish), while preserving cautious `MISSED_ESTIMATED` wording and eliminating `"You have -X min"`.
    2. `formatTelegramAlertText()` used `"Expected Arrival/Departure"` even for `(observed)` timestamps and `"Available Transfer: -4 min"`. Replaced with provenance-specific labels (`Actual` for `observed`, `Expected` for `predicted`, `Estimated (derived)`, `Scheduled (no live tracking)`) and `"Missed by: X"` for confirmed missed alerts.
    3. `verify-telegram-manual.ts` `send-critical` marked `99701` `observed` at `23:57`, then `send-missed` rewrote `99701` to `observed` `00:11`. Fixed by making default `escalate` scenario start with both trains `predicted` (`T_crit+6m` & `T_crit+20m` -> `CRITICAL`) and confirm `observed` departure `T_crit+20m` + late `observed` arrival `T_crit+24m` (`Missed by: 4 min`) without ever altering an observed event, while keeping `post-arrival` as an independent scenario that forbids `send-missed`.
    4. `makeDynamoManualDeps.deleteTable` swallowed all `DeleteTableCommand` errors via `.catch(() => {})`. Fixed to catch only `ResourceNotFoundException` (`alreadyAbsent: true`), rethrow unexpected DynamoDB errors, and enforce `FogMode_tg_manual*` prefix guard.
  - **Worker vs SAM Lambda Clarification:** `backend/handlers/telegramPoller.ts` is an auxiliary handler module for `getUpdates` polling; Telegram long-polling runs as local worker `npm run worker:telegram` (`backend/workers/telegramWorker.ts`), while `template.yaml` and `scripts/build-lambdas.mjs` deploy/bundle `api.apiHandler` and `monitorTick.monitorTickHandler` cleanly 1-to-1.
- **Phase 4B.1 — Targeted Correctness & Reliability Audit (`2026-12-18 01:00 IST`):**
  - **A. Telegram Update Durability (`backend/services/telegramPollerService.ts`, `dynamoRepo.ts`, `inMemoryRepo.ts`):** Replaced one-shot `claimUpdateDedupe()` + advance-anyway offset logic with expiring `PROCESSING` claims (`claimToken`, `claimExpiresAt`, `attempts`, `maxAttempts`) transitioning atomically to `DONE | FAILED_RETRYABLE | FAILED_TERMINAL`. `setPollOffset()` now advances monotonically strictly across contiguous `DONE` or exhausted `FAILED_TERMINAL` updates, preventing earlier retryable failures from being skipped when later updates in the batch succeed; infrastructure errors rethrow into the durable retry path instead of sending false `"Alert is expired"` responses.
  - **B. Atomic Telegram Binding (`dynamoRepo.ts`, `inMemoryRepo.ts`, `telegramPollerService.ts`):** Added `bindChatWithCode()` using a single 3-item `TransactWriteCommand` (code `CONSUMED` + `ACTIVE` journey `telegramChatId` guard blocking cross-chat overwrites + `TG_CHAT#<chatId>` reverse link), eliminating partial bindings and supporting safe idempotent retries for the same `chatId`.
  - **C. `UNKNOWN_NOTICE` After ACK (`backend/services/outboxService.ts`):** Removed `'UNKNOWN_NOTICE'` from `isAckSuppressibleKind` in `evaluateSuppressionReason()` so a prior `CRITICAL` ACK no longer suppresses the one-time `UNKNOWN_NOTICE` while retaining exact-notification deduplication.
  - **D. Authoritative Outbox Revalidation & `ESTIMATED_MISSED_CLEARED` (`backend/services/outboxService.ts`):** Ordered `STOPPED_BY_USER` / `STOPPED` ahead of `MISSED_CONFIRMED`, suppressed downgraded `ESCALATION` (`confirmedLevel < record.level`), suppressed stale `ESCALATION`/`REMINDER`/`RECOVERY` while `UNKNOWN`, suppressed obsolete `UNKNOWN_NOTICE` after recovery, and suppressed obsolete `RECOVERY` after renewed episodes. Preserved valid `ESTIMATED_MISSED_CLEARED` alerts for both closed `SAFE` and still-active `WATCH`/`AT_RISK`/`CRITICAL` episodes while suppressing obsolete ones.
  - **E. Single Poller Ownership & Mandatory Lease Fencing (`backend/workers/telegramWorker.ts`, `telegramClient.ts`, `dynamoRepo.ts`):** Added DynamoDB-backed `PK = TELEGRAM_POLLER, SK = LEASE` (`claimPollerLease`, `renewPollerLease`, `releasePollerLease`), mandatory `TransactWriteCommand` lease-fenced `completeUpdateProcessing` & `setPollOffset` inside `runTelegramWorkerLoop()` (aborting via `PollerLeaseLostError`), periodic lease renewal compatible with long-polling, clean shutdown release, and bounded exponential backoff + circuit cap on HTTP `409 Conflict`.
  - **F. Strict Private-Chat & Callback Authorization (`backend/services/telegramPollerService.ts`):** Restricted `/start`, `/status`, `/stop`, and callbacks strictly to `chat.type === 'private'` with `String(cb.from.id) === String(cb.message.chat.id) === journey.telegramChatId`, active-episode match (`episodeActive && episodeId === parsed.episode`), and verified `SENT` Telegram delivery proof (`telegramMessageId` match; never accepting `CLAIMED` alone as proof). Legitimate `sendMessage`-before-`SENT` in-flight races pause safely via retryable `DeliveryConfirmationPendingError` without premature ACK or button markup mutation.
  - **G. Channel-Specific Reminder Gating (`backend/services/monitorService.ts`, `backend/services/outboxService.ts`):** Split `dashboardCriticalDeliveredAt` and `telegramCriticalDeliveredAt` so Dashboard delivery alone cannot trigger `TELEGRAM` reminders while Telegram `CRITICAL` is `PENDING`/`FAILED`, falling back to Dashboard only if unlinked or `PERMANENT_FAILED`, plus authoritative per-channel prior `CRITICAL` `SENT` checks inside `runOutboxOnce()`.
  - **Manual Cleanup & Deferred UI:** Tightened `scripts/verify-telegram-manual.ts` table guards from `.startsWith('FogMode_tg_manual')` to exact `=== 'FogMode_tg_manual'`. Expanded `shared/engine/policy.test.ts` to 32 independent scenario tests. Telegram inline `"Alternatives"` button remains explicitly deferred to Phase 5 alongside `GET /journeys/:id/alternatives`.
- **Phase 4B.2 — Final Three Targeted Corrections (`2026-12-18 01:15 IST`):**
  - **1. Delivery-Confirmation Pending State (`telegramPollerService.ts`, `dynamoRepo.ts`, `inMemoryRepo.ts`, `shared/types.ts`):** Added dedicated `PENDING_CONFIRMATION` state with `nextAttemptAt` delay and bounded `pendingSinceUtc` / `pendingConfirmationMaxWaitSeconds` / `maxPendingConfirmationPolls` caps. `DeliveryConfirmationPendingError` restores any claim-incremented infra attempt (`attemptsIncrementedOnClaim`), preventing send-before-`SENT` races from burning ordinary failure retries while also avoiding busy loops and unbounded blocks.
  - **2. Strict `telegramMessageId` Match (`telegramPollerService.ts`):** Removed `n.telegramMessageId === undefined` fallback on `SENT` Telegram notifications; callbacks now authorize **only** against `SENT` Telegram records carrying a valid positive integer `telegramMessageId` matching `cb.message.message_id`.
  - **3. Durable Terminal Completion & Safe Terminalization (`telegramPollerService.ts`, `dynamoRepo.ts`):** Checked `completeUpdateProcessing()`'s boolean return on failure outcomes (`FAILED_TERMINAL` only advances contiguous `nextOffset` if durable write returned `true`), and removed `.catch(() => {})` from `DynamoTelegramRepo.claimUpdateForProcessing()` terminalization so unexpected DB errors rethrow and conditional races re-read `ConsistentRead` state instead of falsely returning `ALREADY_TERMINAL`.
- **Deferred Scope (Phase 5):** Open-Meteo weather context, alternative train search (`GET /journeys/:id/alternatives` + Telegram Alternatives button), and React/Tailwind frontend UI.
