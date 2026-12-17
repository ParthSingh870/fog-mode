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
