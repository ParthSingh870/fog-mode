# Fog Mode — B4 Live Monitoring Proof Runbook (Windows CMD)

**Project:** Fog Mode | **Team:** NeuralNexus | **Hackathon:** AWS Winter Hacks 2026

> [!IMPORTANT]
> This runbook governs real **RailRadar LIVE API** requests and **real Telegram** delivery using the local AWS emulation stack (`DynamoDB Local` + `LocalStack SQS & EventBridge Scheduler`).
> - Every upstream RailRadar attempt is protected by **two atomic guards**: monthly `BudgetRepo` (`reserveFloor >= 150`, `requireSynced = true`) AND the **B4 campaign guard** (`PROOF_CAMPAIGN#B4`, hard ceiling **40 HTTP attempts** across preflight smoke, live monitoring ticks, and live alternatives).
> - Never fake delays, never lower transfer thresholds to force an alert, never print `.env` secrets or raw payloads, and never touch unrelated Docker containers (`hostel-postgres`, `hostel-redis`).
> - Always keep `FOGMODE_ENABLE_LIVE_RAILRADAR=false` and `fog-monitor-1m` `DISABLED` outside the active proof window.

---

## 1. Environment & Honesty Notes (Local AWS Emulation vs Cloud AWS)

- **What runs against real external services in B4:**
  - Real HTTPS calls to **RailRadar** (`LiveRailRadarProvider` + `LiveAlternativesProvider`).
  - Real Bot API calls to **Telegram** (`@FogModeAlertsBot`) for `/start` linking, alerts, `"Got it"` ACK, and `"View Alternatives"`.
- **What runs on local AWS emulation in B4:**
  - **DynamoDB Local** (`http://127.0.0.1:8000`, table `FogMode`, `PK/SK`, `GSI1`, TTL).
  - **LocalStack** (`http://127.0.0.1:4566`, EventBridge Schedule `fog-monitor-1m`, SQS queue `fog-monitor` with RedrivePolicy to `fog-monitor-dlq`).
  - Local Node/TypeScript runtime hosts running the exact same handlers/services built into Lambda (`template.yaml`, `apiHandler`, `monitorTickHandler`) plus long-polling workers (`sqsWorker`, `outboxWorker`, `telegramWorker`).
  - **Cost & cloud claim honesty:** No AWS cloud account deployment or paid cloud spend occurs during local B4 proof; report DynamoDB/SQS/Scheduler as local emulation and cite `sam validate --lint` + `npm run build:lambdas` separately.

---

## 2. Pre-Flight Verification (Zero Live Quota Consumed)

Run all steps from **Windows Command Prompt (`cmd.exe`)** inside the repository root:

```cmd
:: 1. Verify TypeScript & automated offline + local infra test suites
npm run typecheck
npm test
npm run test:private
npm run test:ddb
npm run test:localstack

:: 2. Read-only infrastructure & safety status check (exit 0 = healthy, exit 1 = safety error, exit 2 = missing infra)
npm run proof:status

:: 3. Check LocalStack scheduler & queue depths without purging
npm run scheduler:status
```

### Expected Pre-Flight State
- `npm run typecheck`, `npm test`, `npm run test:private`, `npm run test:ddb`, and `npm run test:localstack`: all passing cleanly.
- If `proof:status` reports missing infrastructure (`exit 2`):
  - Table missing -> `npm run ddb:bootstrap`
  - Queues/schedule missing -> `npm run aws:bootstrap` followed by `npm run scheduler:pause`
  - Unsynced budget -> sync with conservative count (Step 3 below).
- Verify `scheduler.state` is **`DISABLED`** before starting live setup. Notice existing queue messages in `fog-monitor` must **not** be blindly purged if testing queue backlog unless explicitly intended; confirm queue behavior before enabling scheduler.

---

## 3. Budget Synchronization & Safe Baseline

Before starting any live attempt:

1. Check your **RailRadar dashboard** manually in your browser.
2. Check current internal DynamoDB budget via `npm run proof:status` (look at `dynamodb.budget.used` and `dynamodb.budget.usableRemaining`).
3. If the RailRadar dashboard shows higher usage than internal DynamoDB, update DynamoDB upward cleanly (note: `syncFromProvider` preserves `max(existingUsed, dashboardUsed)` so conservative internal usage is never lowered):

```cmd
npm run budget:sync -- --used <CURRENT_USED> --limit 500 --reserve 150
```

4. Confirm `usableRemaining >= 40` and `reserveFloor >= 150`.

---

## 4. Open Capped B4 Proof Campaign (`<= 40` Requests)

- Open the shared atomic B4 campaign lock in DynamoDB (`PROOF_CAMPAIGN#B4`) and private metadata file (`backend/samples/private/live-proof-run.json`):

```cmd
npm run proof:begin -- --cap 40 --confirm
```

- **Cumulative Same-Cycle Accounting (Important!):** Within the same monthly billing cycle (`cycleKey`), closing (`proof:end`) and reopening (`proof:begin`) preserves cumulative `usedAttempts` and `byPath` — counters do **NOT** reset to zero! `effectiveAllowance = max(0, min(cap - usedAttempts, usableMonthlyRemaining))`. If `usedAttempts >= cap` (`40`), same-cycle reopening is refused (`PROOF_CAMPAIGN_EXHAUSTED`). Counters reset to `0` only on a genuinely new `cycleKey`. Never attempt to erase or restart campaigns to reclaim budget.
- **Fresh Auto-Generated Run IDs (No Manual Reuse):** `npm run proof:begin` rejects manually supplied `--run-id` flags and always generates a fresh `b4_<UTC>_<rand>` run ID automatically so previously bound/stale guards or providers cannot be re-enabled by reusing a historical ID (`--run-id` remains supported on `npm run proof:end` for targeted closure and metadata recovery). *(Internal API limitation: programmatic `beginProofCampaign()` / `ProofCampaignRepo.begin()` still accept an optional caller-supplied `runId` for deterministic test fixtures without a historical ID registry.)*

Copy the printed `runId` (`b4_...`) and note `baselineMonthlyUsed`, `usedAttempts`, and `effectiveAllowance`. Check `npm run proof:status` to confirm `readiness: "INFRASTRUCTURE_READY"` or `"LIVE_READY"` (once live env vars are active in your proof terminals — note `proof:status` inspects shell env in your control terminal alongside DynamoDB/LocalStack probes).

Wait until Step 6 before enabling `fog-monitor-1m`. Keep `FOGMODE_ENABLE_LIVE_RAILRADAR=false` until executing Steps 5–7.

---

## 5. Controlled Live Preflight Smoke (`12367 -> 20801 @ PNBE`)

Open a dedicated **Proof Terminal** with explicit B4 opt-in:

```cmd
set DYNAMODB_ENDPOINT=http://127.0.0.1:8000
set DYNAMODB_TABLE_NAME=FogMode
set FOGMODE_PROFILE=aws-local
set FOGMODE_ENABLE_LIVE_RAILRADAR=true
set FOGMODE_B4_PROOF=true
set FOGMODE_B4_PROOF_RUN_ID=<RUN_ID>

:: Preflight live check (counts against B4 <= 40 cap; max 2 attempts, explicit 45 min extra_mobility preset)
npm run live:smoke -- --max-requests 2 --transfer 45
```

*(If Train A or Train B started yesterday in IST — e.g., cross-midnight run — pass `--dateA YYYY-MM-DD --dateB YYYY-MM-DD` explicitly instead of relying on today's IST date default. **Historical collector guard:** confirmed live `npm run collect:fixtures -- --confirm` is enforced against an `OPEN` `PROOF_CAMPAIGN#B4` both at preflight and atomically inside DynamoDB `TransactWriteCommand` reservation (`PROOF_CAMPAIGN_ACTIVE`, dry-run remains allowed with 0 HTTP/DB/file writes); `--max-requests 2` with zero auto-retries leaves `38/40` cumulative requests when `cap=40`.)*

### GO / NO-GO Decision Criteria

Inspect the redacted `live:smoke` JSON output (`trainA`, `trainB`, `connection`, `risk`, `upstreamHttpAttempts`):

- **GO Criteria:**
  1. Both `12367` and `20801` resolve valid `PNBE` stops (`DATA_LABEL = LIVE`) with fresh `sourceUpdatedAt` (`stale: false`).
  2. Neither train is rejected by `401` / `403` / `429` or `NOT_TRACKED_YET`.
  3. Incoming train `12367` has not already settled into an uninteresting historical completed state hours ago (i.e. live tracking is actively progressing or interchange gap is actively relevant for live evaluation with `extra_mobility` = **45 minutes**).
  4. Optional pre-check for `PNBE -> NDLS` alternatives capacity: confirm remaining B4 allowance still leaves comfortable budget (`>= 30` requests left out of `40`) for live monitoring ticks and interactive callbacks.
- **NO-GO / Fallback Rules (Zero Fake Data):**
  - If RailRadar returns `NOT_TRACKED_YET`, empty stops, stale timestamps, or trains have already cleared `PNBE` for the day:
    - Do **not** fabricate delays, do **not** lower `requiredTransferMinutes` just to manufacture a fake CRITICAL alert, and do **not** alter timestamps.
    - Either close the campaign immediately (`npm run proof:end -- --confirm --reason NO_GO_WINDOW_UNSUITABLE`), wait for the next valid departure window, or switch explicitly to a documented **`RECORDED`** / **`SIMULATED`** demonstration and label every output `[RECORDED]` or `[SIMULATED]`.
    - Wait: even if `12367 -> 20801` evaluates honestly as **`SAFE`** (or **`UNKNOWN`** due to RailRadar source freshness), that **honest `LIVE` result** is valid proof! Never invent non-observed alerts.

---

## 6. Start Local API + Workers Under B4 Campaign Protection

Open **4 Windows CMD terminals** in the repo root, setting the same B4 environment in each terminal (`<RUN_ID>` from `proof:begin`):

### Common Env Block for Terminals 1–4
```cmd
set DYNAMODB_ENDPOINT=http://127.0.0.1:8000
set DYNAMODB_TABLE_NAME=FogMode
set SQS_ENDPOINT=http://127.0.0.1:4566
set SQS_QUEUE_URL=http://127.0.0.1:4566/000000000000/fog-monitor
set AWS_REGION=us-east-1
set FOGMODE_PROFILE=aws-local
set FOGMODE_PROVIDER=live
set FOGMODE_STORAGE=dynamodb
set FOGMODE_ENABLE_LIVE_RAILRADAR=true
set FOGMODE_B4_PROOF=true
set FOGMODE_B4_PROOF_RUN_ID=<RUN_ID>
set FOGMODE_MOCK_TELEGRAM=false
```

### Start Processes (One Per Terminal)
- **Terminal 1 (HTTP API on `http://127.0.0.1:3001`):**
  ```cmd
  node --env-file-if-exists=.env --import tsx backend/dev/apiServer.ts
  ```
- **Terminal 2 (SQS Monitor Worker):**
  ```cmd
  node --env-file-if-exists=.env --import tsx backend/workers/sqsWorker.ts
  ```
- **Terminal 3 (Transactional Outbox Worker):**
  ```cmd
  npm run worker:outbox
  ```
- **Terminal 4 (Telegram Long-Poller Worker):**
  ```cmd
  npm run worker:telegram
  ```

Verify readiness before enabling the 1-minute scheduler (in a 5th Admin/Control CMD window with the same `FOGMODE_*` vars):

```cmd
npm run proof:status
```
Confirm `readiness: "LIVE_READY"`, `exitCode: 0`, `liveBlockers: []`, and positive `effectiveAllowance`. Notice `verificationSources` clearly distinguishes flags inferred from the current shell environment (`profile`, `storage`, `provider`, `optIn`, secret presence) from directly probed state (`DynamoDB`, `LocalStack`, `.gitignore`, `live-proof-run.json`). If Terminals 1–4 run in separate CMD windows with different env vars, verify those terminals carry the same `FOGMODE_*` settings shown above.

### Rate-Limit Pacing & Lifetime Cap Operational Rules
- **Per-instance pacing (`2200 ms`):** In active B4 proof mode, `LiveRailRadarProvider` and `LiveAlternativesProvider` enforce `2200 ms` minimum spacing (`~27 req/min`, under RailRadar's `30/min` limit) serialized inside each provider instance **before** budget/campaign reservation (cancelled waits consume `0` slots).
- **Important scope limit:** Rate pacing is **per provider instance / process**, NOT globally shared across separate worker processes (`sqsWorker`, `apiServer`, `worker:telegram`). Keep **only one active LIVE journey** monitored at a time, avoid triggering manual `/alternatives` at the exact tick second, and **never** restart workers or add extra processes as a workaround for quota/pacing limits.
- **`worker:telegram` lifetime alternatives cap (`2` upstream calls) & stale run ID binding:** Terminal 4 (`telegramWorker`) instantiates `LiveAlternativesProvider` **once** at startup with default `maxOperationRequests = 2` (up to `2` uncached live `/trains/between/` fetches across its process lifetime; repeat taps within `600 s` use DynamoDB route cache with `0` upstream requests). Every `ProofRequestGuard` binds permanently to its explicit/env or first-validated/init campaign `runId`; if campaign A closes (`proof:end`) and campaign B opens (`proof:begin`), existing provider/worker instances from campaign A fail closed (`PROOF_CAMPAIGN_RUN_ID_MISMATCH`) even if `live-proof-run.json` or env vars now point to B — construct fresh providers (restart `sqsWorker` / `worker:telegram` / `apiServer`) when rotating to campaign B. Once `2` uncached live fetches occur in one session, further uncached taps wait for cache hits (`worker:telegram` must be restarted only if another uncached date is legitimately needed and cumulative B4 allowance permits).

---

## 7. Create Live Journey, Bind Telegram & Enable Scheduler

In your 5th **Control Terminal**:

1. **Create LIVE Journey (`12367 -> 20801 @ PNBE -> NDLS`, `extra_mobility` = 45 min):**

```cmd
curl.exe -s -X POST http://127.0.0.1:3001/journeys -H "Content-Type: application/json" -d "{\"trainANumber\":\"12367\",\"trainADate\":\"<TRAIN_A_YYYY_MM_DD>\",\"trainBNumber\":\"20801\",\"trainBDate\":\"<TRAIN_B_YYYY_MM_DD>\",\"interchangeStation\":\"PNBE\",\"destinationStation\":\"NDLS\",\"profilePreset\":\"extra_mobility\",\"language\":\"en\",\"dataMode\":\"LIVE\"}"
```

Save the returned values from JSON immediately:
- `journeyId` (`jrn_...`)
- `journeyToken` (passed ONLY in `x-journey-token` header; NEVER log/save publicly!)
- `telegramDeepLink` (`https://t.me/FogModeAlertsBot?start=...`)

2. **Bind Telegram Chat:**
   - Open `telegramDeepLink` in Telegram and tap **Start** (only once).
   - Terminal 4 (`worker:telegram`) confirms binding and sends confirmation message (`"Linked to @FogModeAlertsBot"` / active summary).
   - Verify public summary:
     ```cmd
     curl.exe -s http://127.0.0.1:3001/journeys/<JOURNEY_ID>
     ```

3. **Enable LocalStack EventBridge Schedule (`fog-monitor-1m`):**

```cmd
npm run scheduler:resume
npm run proof:status
```
- **When `MONITORING_ACTIVE` triggers:** Immediately after `scheduler:resume`, `proof:status` reports `readiness: "LIVE_READY"` with `scheduledMonitoringConfigured: true` and `workerActivityVerified: false` until Terminal 2 (`sqsWorker`) actually receives a tick and records a fresh heartbeat in `WATCHDOG#MONITOR` (`<= 180 s` stall window). Once `sqsWorker` processes/heartbeats cleanly while the scheduler is `ENABLED`, re-running `npm run proof:status` confirms `readiness: "MONITORING_ACTIVE"` (`workerActivityVerified: true`).

---

## 8. Live Observation & Verification Checklist

While `fog-monitor-1m` triggers once per minute (`rate(1 minute)`):

1. Watch **Terminal 2 (`sqsWorker`)**: processes ticks, enforces adaptive polling (`nextCheckAt`), respects B4 campaign cap (`<= 40`) & rate pacing, and skips duplicate ticks cleanly.
2. Watch **Terminal 3 (`worker:outbox`)**: delivers any triggered `DASHBOARD` and `TELEGRAM` alerts independently.
3. Inspect public summary, history, and risk endpoints:
   ```cmd
   curl.exe -s http://127.0.0.1:3001/journeys/<JOURNEY_ID>
   curl.exe -s "http://127.0.0.1:3001/journeys/<JOURNEY_ID>/history?limit=20"
   curl.exe -s http://127.0.0.1:3001/journeys/<JOURNEY_ID>/risk
   ```
4. Inspect token-protected notifications & live alternatives:
   ```cmd
   curl.exe -s -H "x-journey-token: <JOURNEY_TOKEN>" http://127.0.0.1:3001/journeys/<JOURNEY_ID>/notifications
   curl.exe -s -H "x-journey-token: <JOURNEY_TOKEN>" http://127.0.0.1:3001/journeys/<JOURNEY_ID>/alternatives
   ```
5. Verify Telegram UX (if a `WATCH` / `AT_RISK` / `CRITICAL` / `MISSED` notification was legitimately generated):
   - Confirm alert carries `[LIVE]` badge (never `[SIMULATED]`), accurate provenance labels (`Actual` vs `Expected`), and no negative `"You have -X min"` phrasing.
   - Tap **`Got it ✓`** -> verify button changes to **`Acknowledged ✓`** while **`View Alternatives`** remains usable.
   - Tap **`View Alternatives`** -> confirm reply lists up to 3 `[LIVE]` alternatives (`PNBE -> NDLS`) with `ACK` state and journey lifecycle unchanged, and repeated checks hit the 600s DynamoDB route cache (`upstreamHttpAttempts: 0`, `cacheAgeSeconds >= 0`).
6. Track campaign consumption anytime (read-only):
   ```cmd
   npm run proof:status
   ```
   Confirm `usedAttempts <= 40` (`byPath`: `preflight`, `monitoring`, `alternatives`). If `usedAttempts === 40`, monitoring degrades gracefully to `UNKNOWN` (`API_BUDGET_PROTECTED`) without crashing workers or bypassing reserve floor `150`.

---

## 9. Mandatory Post-Proof Cleanup & Lock-Down

Perform **ALL** cleanup steps immediately in exact order after proof completion or NO-GO abort:

```cmd
:: 1. Stop LocalStack 1-minute scheduler FIRST
npm run scheduler:pause
npm run scheduler:status

:: 2. MANDATORY: Stop active test journey cleanly via HTTP API BEFORE shutting down apiServer
curl.exe -s -X POST -H "x-journey-token: <JOURNEY_TOKEN>" http://127.0.0.1:3001/journeys/<JOURNEY_ID>/stop

:: 3. Verify GET /journeys/<JOURNEY_ID> returns status="STOPPED" before closing workers/API
curl.exe -s http://127.0.0.1:3001/journeys/<JOURNEY_ID>

:: 4. Close Terminals 1-4 cleanly (Ctrl+C in each worker/API terminal) AFTER STOP succeeded

:: 5. Close B4 campaign lock cleanly (locks DB item & live-proof-run.json while preserving cumulative counts)
npm run proof:end -- --confirm --reason B4_PROOF_COMPLETE

:: 6. Disable live opt-in env vars in control CMD window
set FOGMODE_ENABLE_LIVE_RAILRADAR=false
set FOGMODE_B4_PROOF=false
set FOGMODE_B4_PROOF_RUN_ID=

:: 7. Final read-only health verification
npm run proof:status
npm run scheduler:status
```

> [!WARNING]
> **Critical Ordering & Recovery Rules:**
> - **Always run `POST /journeys/:id/stop` BEFORE stopping `apiServer` (Terminal 1)!** Never ignore a failed `STOP` and never substitute SQS `queue:purge` — purging queues leaves the DynamoDB `ACTIVE` journey open in `GSI1`.
> - **If `apiServer` was stopped prematurely or `STOP` failed:** Restart Terminal 1 temporarily (even with `FOGMODE_ENABLE_LIVE_RAILRADAR=false`), re-run `POST /journeys/:id/stop` until `status === "STOPPED"`, then stop Terminal 1 and run `proof:end`.
> - **If `proof:end` succeeds in DB but local metadata write fails:** Cumulative `usedAttempts` is preserved safely in DynamoDB; fix disk permissions on `backend/samples/private/` and re-run `npm run proof:status` / `npm run proof:end -- --confirm` to resync `live-proof-run.json`.

### Final Evidence Capture
1. Fill out a local redacted copy of `docs/live-proof-result.template.md` using observed metrics from `npm run proof:status`, `live:smoke`, and redacted API/Telegram timestamps (never pasting `.env` keys, `journeyToken`, Telegram `chatId`, binding links, or raw RailRadar JSON responses).
2. Cross-check **RailRadar dashboard** request count against `dynamodb.budget.used` (`internalUsed`) and `proofCampaign.usedAttempts` (remember cumulative same-cycle sessions retain prior attempts).
3. Confirm `fog-monitor-1m` is **`DISABLED`** and `FOGMODE_ENABLE_LIVE_RAILRADAR` is **`false`**.
