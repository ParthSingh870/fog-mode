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
