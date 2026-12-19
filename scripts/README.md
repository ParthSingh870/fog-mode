# Fog Mode Operational & B3 CLI Scripts

All scripts target local resources (`127.0.0.1`) or read-only operations by default, enforce DynamoDB `BudgetRepo` atomic reservations protecting the mandatory `150`-request reserve floor, and never print secrets or raw upstream payloads.

## 1. Real Historical Fixture Collector (`npm run collect:fixtures`)
Implemented in `backend/services/fixtureCollector.ts` + `scripts/collect-fixtures.ts`.

- **Default Dry-Run (0 HTTP calls, 0 file writes, 0 budget consumption):**
  ```cmd
  npm run collect:fixtures -- --target-pairs 20 --max-requests 40
  ```
- **Controlled Pilot Run (max 2 HTTP requests — verify historical endpoint support first):**
  ```cmd
  set FOGMODE_ENABLE_LIVE_RAILRADAR=true
  npm run collect:fixtures -- --max-requests 2 --confirm
  ```
- **Remaining Campaign Collection (capped at 40 cumulative campaign HTTP attempts):**
  - If pilot used 2 HTTP attempts, remaining cumulative campaign allowance under `campaignCap=40` is `38`:
  ```cmd
  npm run collect:fixtures -- --target-pairs 20 --max-requests 38 --campaign-cap 40 --confirm
  set FOGMODE_ENABLE_LIVE_RAILRADAR=false
  ```

### Failure Handling & Resume Guarantees
- **Active B4 campaign prohibition:** Dry-run (`--confirm` omitted) remains non-mutating and permitted anytime (`0` HTTP, `0` DB/file writes). Confirmed live collection (`--confirm`) checks `PROOF_CAMPAIGN#B4` at preflight and enforces `attribute_not_exists(PK) OR #status = :closedStatus` atomically inside DynamoDB `TransactWriteCommand` during every historical budget reservation (`PROOF_CAMPAIGN_ACTIVE`), failing closed on storage errors with zero fallback to unguarded monthly budget. Any single historical reservation already committed before `proof:begin` completes is ordered before `baselineMonthlyUsed` and is not retroactively cancelled mid-HTTP, while all subsequent historical attempts are rejected.
- **Rate limit pacing:** Enforces `>= 2200 ms` minimum spacing between upstream HTTP requests (`<= 27 req/min`, under RailRadar's `30/min` limit).
- **Immediate stop conditions (0 auto-retries):** Aborts cleanly on HTTP `401`, `403`, `429`, `5xx`, network timeout, or `BUDGET_PROTECTED`, persisting `backend/samples/private/fixtures-manifest.json` and `backend/samples/private/fixtures-ledger.jsonl`.
- **Safe resume & reuse:** Never overwrites existing valid `<train>_<startDate>.json` files (`0` HTTP cost on reuse). Tracks mid-pair partial state (`PARTIAL_A_ONLY`) and failed single-train keys (`failedTrainKeys`) so resumed runs fetch only missing train halves and skip previously failed/not-running runs.

## 2. Private Real Hero Export (`npm run export:hero`)
Implemented in `backend/services/heroExporter.ts` + `scripts/export-real-hero.ts`.

```cmd
npm run export:hero
```
- Normalises the gitignored 10 Dec 2026 private fixtures (`12367_2026-12-10.json`, `20801_2026-12-10.json`, optional `12309_2026-12-10.json`), verifies the exact `2455s` PNBE interchange gap and `WATCH`/`AT_RISK`/`CRITICAL` outcomes (`25`/`35`/`45` min), and writes normalized local-only replay data to `backend/samples/private/hero-10dec-recorded.private.json` (refuses any public directory under `frontend/`, `fixtures/`, `shared/`, or `docs/`).

## 3. Live Alternatives Smoke (`npm run alternatives:smoke`)
```cmd
:: Dry-run (0 HTTP calls)
npm run alternatives:smoke -- --from PNBE --to NDLS --max-requests 2

:: Controlled LIVE check (requires FOGMODE_ENABLE_LIVE_RAILRADAR=true)
npm run alternatives:smoke -- --from PNBE --to NDLS --max-requests 2 --confirm
```

## 4. B4 Proof Campaign Control, Live Smoke & Read-Only Status (`npm run proof:*`, `live:smoke`)
Implemented in `backend/services/proofCampaign.ts`, `backend/services/proofStatus.ts`, `backend/services/liveSmoke.ts`, `scripts/proof-control.ts`, `scripts/proof-status.ts`, and `scripts/live-smoke.ts`. See [`docs/live-proof-runbook.md`](../docs/live-proof-runbook.md) for the complete Windows CMD operating procedure.

```cmd
:: Read-only readiness & safety check (0 HTTP calls, 0 DB mutations, exit 0/1/2)
:: Distinguishes inferred env flags vs probed infra & requires WATCHDOG#MONITOR worker activity for MONITORING_ACTIVE
npm run proof:status

:: Open atomic B4 campaign lock (hard cap <= 40 shared across preflight, monitoring & alternatives;
:: same monthly cycleKey reopens carry forward cumulative usedAttempts without reset)
npm run proof:begin -- --cap 40 --confirm

:: Controlled B4 preflight live check (strictly requires FOGMODE_ENABLE_LIVE_RAILRADAR=true)
npm run live:smoke -- --max-requests 2 --transfer 45

:: Close B4 campaign lock cleanly after POST /journeys/:id/stop (never substitute queue:purge)
npm run proof:end -- --confirm
```

- **Important operational limits:** `LiveRailRadarProvider` and `LiveAlternativesProvider` serialize `2200 ms` request spacing per provider instance/process before quota reservation (`abort` cancels consume `0` slots), which does not synchronize across separate worker processes; run one LIVE journey at a time during B4 proof. `worker:telegram` creates one `LiveAlternativesProvider` at startup (`maxOperationRequests = 2` uncached upstream calls per worker lifetime).

## 5. Isolated End-to-End Local AWS Proof (`npm run aws:proof`)
Implemented in `backend/services/awsProof.ts` and `scripts/aws-proof.ts`. See [`docs/aws-architecture.md`](../docs/aws-architecture.md) and [`docs/backend-readme-section.md`](../docs/backend-readme-section.md) for architecture and interpretation details.

```cmd
:: Human-readable proof summary (requires running DynamoDB Local 8000 & LocalStack 4566; zero .env or API keys)
npm run aws:proof

:: Machine-readable redacted JSON report
npm run aws:proof -- --json
```

- Creates strictly isolated temporary resources (`FogMode_proof_<id>`, `fog-monitor-proof-<id>`, `fog-monitor-proof-dlq-<id>`, `fog-monitor-proof-schedule-<id>`), verifies genuine LocalStack EventBridge Scheduler -> SQS delivery -> local worker -> Lambda-compatible `monitorTickHandler` -> risk engine + policy -> DynamoDB -> transactional outbox -> `DashboardSink` -> in-process protected API check -> controlled duplicate replay idempotency, then cleans up ONLY temporary proof resources without touching `FogMode`, `fog-monitor`, `fog-monitor-dlq`, or `fog-monitor-1m`.

## 6. Manual SIMULATED Telegram E2E Verification (`npm run telegram:verify`)
Targets only the isolated `FogMode_tg_manual` DynamoDB Local table in strict `SIMULATED` mode with `destinationStation: NDLS`:

```cmd
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts prepare
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts wait-bind
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts send-critical
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts verify-ack
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts verify-alternatives
node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts cleanup
```
