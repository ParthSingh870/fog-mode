# Fog Mode — Frontend & Replay Handoff Guide (Task B1)

This guide enables Track F (**Nilesh**) to develop, run, and test the **Setup**, **Monitor**, **Got it**, **Stop**, and **Notifications** frontend workflows locally without Docker, AWS credentials, RailRadar API keys, private samples, or a real Telegram bot token.

---

## 1. Base URLs

| Mode | Base URL | Notes |
|---|---|---|
| Integrated Dev Stack (`npm run dev:stack`) | `http://127.0.0.1:3001` | Shared in-memory state, automatic `SIMULATED` scenario loop (~25–35s to `CRITICAL`), mock Telegram links, CORS enabled for Vite (`*` / `http://localhost:5173`). |
| Dev API only (`npm run api:dev`) | `http://127.0.0.1:3001` | HTTP handlers only (no background monitoring ticks). |
| AWS SAM Local (`sam local start-api`) | `http://127.0.0.1:3000` | Lambda + DynamoDB Local testing (Track B / integration). |

---

## 2. Quick Start in Windows CMD (No Docker / No `.env` Needed)

```cmd
npm install
npm test
npm run dev:stack -- --seed
```

When `--seed` starts, the terminal prints a ready-to-use local development journey (`99201 -> 99202 @ PNBE -> NDLS`, `SIMULATED`):
- `journeyId` (e.g. `jrn_...`)
- `token` (local development token)
- `summaryUrl` and `historyUrl`

> **Note:** `dev:stack` operates exclusively in `SIMULATED` mode using an advancing simulated clock (`+15` simulated minutes every `4` real seconds by default; override tick cadence with `DEV_STACK_TICK_MS=3000`). Explicit `dataMode: "LIVE"` or `"RECORDED"` requests are rejected with `400 INVALID_ACTION`. `dev:stack` refuses to start if `FOGMODE_PROFILE=prod`, `NODE_ENV=production`, or `FOGMODE_ENABLE_LIVE_RAILRADAR=true`.

---

## 3. Authentication Rule (Strictly Header-Only)

`POST /journeys` returns a one-time `token`.
- Store `token` in memory or `localStorage` on the client.
- Pass it on **protected endpoints** (`POST /acknowledge`, `POST /stop`, `GET /notifications`, `POST /telegram/link`) using either:
  - `Authorization: Bearer <token>`
  - `X-Journey-Token: <token>`
- **Never** append `?token=...` in any URL or deep link; query-string tokens are rejected with `401 UNAUTHORIZED`.

---

## 4. Core User Workflow & Windows CMD Examples

### Step 1: Create a Journey (`POST /journeys`)
*(If `dataMode` is omitted on `dev:stack`, it defaults to `SIMULATED`.)*

```cmd
curl -s -X POST http://127.0.0.1:3001/journeys ^
  -H "Content-Type: application/json" ^
  -d "{\"trainANumber\":\"12367\",\"trainADate\":\"2026-12-18\",\"trainBNumber\":\"20801\",\"trainBDate\":\"2026-12-18\",\"interchangeStation\":\"PNBE\",\"profilePreset\":\"luggage\",\"language\":\"en\"}"
```

Response (`201 Created`):
```json
{
  "journeyId": "jrn_abc123def456",
  "token": "48_hex_chars_returned_once",
  "telegramDeepLink": "https://t.me/FogModeAlertsBot?start=mock_dev_link_not_active",
  "telegramLinkExpiresAt": "2026-12-18T12:45:00.000Z",
  "mock": true,
  "journey": {
    "journeyId": "jrn_abc123def456",
    "dataMode": "SIMULATED",
    "status": "ACTIVE",
    "telegramLinked": false
  }
}
```

### Step 2: Poll Journey Summary & Risk (`GET /journeys/:id`, `GET /journeys/:id/risk`)
Recommended UI poll interval: every `4`–`5` seconds on `dev:stack`. Each journey progresses through 6 bounded `SIMULATED` frames (`SAFE -> WATCH #1 -> WATCH #2 -> AT_RISK #1 -> AT_RISK #2 -> CRITICAL`, delivering `WATCH`, `AT_RISK`, and `CRITICAL` dashboard alerts via `decide()` policy rules), then **automatically pauses** scenario progression for that journey so you have unlimited time to inspect, acknowledge (`ACK`), or `STOP` without runaway delays or monitoring expiry. Newly created journeys via `POST /journeys` still progress independently on their own bounded 6-step schedule.

```cmd
curl -s http://127.0.0.1:3001/journeys/jrn_abc123def456
curl -s http://127.0.0.1:3001/journeys/jrn_abc123def456/risk
```

### Step 3: Read Chronological Risk History (`GET /journeys/:id/history`)
Returns public allowlisted risk transitions (`history`) and safe decision summaries (`notifications`, without protected `messageText`). Optional `?limit=N` (default `50`, clamped to `1..100`) returns the latest `N` evaluations ordered chronologically (`oldest -> newest`).

```cmd
curl -s "http://127.0.0.1:3001/journeys/jrn_abc123def456/history?limit=100"
```

### Step 4: Read Protected Dashboard Notifications (`GET /journeys/:id/notifications`)
Returns delivered dashboard alert messages (`dashboardNotifications`), outbox statuses, and acknowledgement state (`ack`).

```cmd
curl -s http://127.0.0.1:3001/journeys/jrn_abc123def456/notifications ^
  -H "Authorization: Bearer YOUR_TOKEN"
```

### Step 5: Acknowledge an Alert ("Got it") (`POST /journeys/:id/acknowledge`)
Suppresses equal/lower repeat alerts and reminders for the active episode while **keeping monitoring `ACTIVE`** (higher confirmed escalations like `MISSED_CONFIRMED` still notify).

```cmd
curl -s -X POST http://127.0.0.1:3001/journeys/jrn_abc123def456/acknowledge ^
  -H "Content-Type: application/json" ^
  -H "X-Journey-Token: YOUR_TOKEN" ^
  -d "{}"
```

### Step 6: Request Mock Telegram Link (`POST /journeys/:id/telegram/link`)
```cmd
curl -s -X POST http://127.0.0.1:3001/journeys/jrn_abc123def456/telegram/link ^
  -H "X-Journey-Token: YOUR_TOKEN"
```

**Mock Telegram Behaviour:** When running in `dev:stack` without a real bot token, the endpoint returns `"mock": true` and a nonfunctional placeholder `"telegramDeepLink": "https://t.me/FogModeAlertsBot?start=mock_dev_link_not_active"`. Display a UI badge noting `"Mock link (no Telegram bot active locally)"`. All production response fields (`journeyId`, `telegramDeepLink`, `expiresAt`, `expiresInSeconds`) stay identical so switching to real Telegram later requires zero frontend changes.

### Step 7: Stop Monitoring (`POST /journeys/:id/stop`)
Idempotently stops monitoring (`status = STOPPED_BY_USER`). No further ticks evaluate or emit alerts for this journey.

```cmd
curl -s -X POST http://127.0.0.1:3001/journeys/jrn_abc123def456/stop ^
  -H "X-Journey-Token: YOUR_TOKEN"
```

### Step 8: Backup Alternatives (`GET /journeys/:id/alternatives`)
Token-protected, read-only endpoint returning ranked alternatives departing `interchangeStation` toward `destinationStation` (the `--seed` journey includes `destinationStation: "NDLS"`). Pass the journey token strictly via header (`X-Journey-Token` or `Authorization: Bearer`), **never** in `?token=`.

> **Polling rule for frontend:** Do **NOT** call `/alternatives` inside the 5–10 s risk polling loop. Fetch it only on demand (e.g. when the user opens the Alternatives drawer or switches to AT_RISK/CRITICAL/MISSED) and rate-limit automatic re-fetches to at most once every **60 seconds**. Live `LIVE` RailRadar alternatives share a 10-minute DynamoDB route cache (`600 s`), enforce a 60-second per-journey refresh cooldown (`refreshCooldownActive: true`), may return additive `partialCoverage: true` / `unsearchedDates: [...]` near midnight when request limits apply, and `BUDGET_PROTECTED` if the 150-request quota reserve floor is reached; `dev:stack` continues serving pure `SIMULATED` alternatives cleanly without keys.

```cmd
curl -s http://127.0.0.1:3001/journeys/jrn_abc123def456/alternatives ^
  -H "X-Journey-Token: YOUR_TOKEN"
```

---

## 5. Data Honesty Labels, Provenance & Freshness
Always render the data label and freshness on every Monitor and Replay card:
- **Labels:** `LIVE` (real RailRadar), `RECORDED` (archived real run / replay), `SIMULATED` (synthetic demo or `dev:stack`). Never combine or mislabel them.
- **Provenance:** `observed` (actual), `predicted` (expected), `derived` (estimated during replay), `scheduled` (no live tracking — never returns `SAFE`).
- **Freshness:** `sourceUpdatedAt` and `ageMinutes` in `trainASummary` / `trainBSummary` / `evaluation` reflect read-time evidence age against the current clock (`null` when missing/invalid, failing closed to `UNKNOWN` beyond `15` minutes on non-`RECORDED` modes). `journey.lastCheckedAt` tracks the latest check attempt separately from accepted `evaluation.evaluatedAt`, and `/history` excludes internally rejected checks so `reconcile()` never locks on rejected timestamps. When `evaluation.stale === true` or `level === 'UNKNOWN'`, display an explicit uncertainty banner and never render it as safe.

---

## 6. CORS & Error Handling
- `dev:stack`, `api:dev`, and SAM `template.yaml` allow `GET, POST, OPTIONS` with `Content-Type`, `Authorization`, and `X-Journey-Token`.
- Standard JSON errors:
  - `400 VALIDATION_ERROR` / `INVALID_JSON` / `INVALID_ACTION`
  - `401 UNAUTHORIZED` (missing/invalid bearer or `X-Journey-Token` header)
  - `404 NOT_FOUND` / `ROUTE_NOT_FOUND`
  - `500 INTERNAL_ERROR`

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing journey token in Authorization or X-Journey-Token header"
  }
}
```

---

## 7. Notes for Nilesh (Shared Types & Backtest Prep)
- Import shared pure engine helpers and types from `../shared/engine` and `../shared/types` (`evaluate`, `evaluateNaiveAOnly`, `decide`, `buildExplanation`). Never import from `backend/**`, `@aws-sdk/*`, or `node:*` inside `shared/**` (enforced by `shared/browserBoundary.test.ts`).
- You can start **Task F0 & F1** (`frontend/`, `shared/replay/`, `fixtures/public/`) immediately.
- Root `package.json` includes `npm run backtest` and `npm run test:backtest`, and root `vitest.config.ts` automatically discovers `backtest/**/*.test.ts` once you create them.

### B3 Private Fixture & Real Hero Backtest Handoff (Parth's Machine Only)
- **Private fixture manifest (`backend/samples/private/fixtures-manifest.json`, gitignored):** Tracks validated completed pairs (`status === "COMPLETE"`), exact origin `trainAStartDate` / `trainBStartDate`, relative filenames (`trainAFile`, `trainBFile`), `interchangeStation` (`"PNBE"`), `observedGapSeconds`, and `replayReady`.
- **Loading raw historical fixtures inside `backtest/` (when running `npm run backtest` on Parth's machine):** Parse raw files solely through `normaliseRailRadarResponse(raw, { label: 'RECORDED', source: 'recorded', fetchedAt })` in `backend/services/normaliser.ts`, include only `manifest.pairs[key].status === 'COMPLETE'` entries with `trainAValid && trainBValid`, and skip any missing/incomplete files without fabricating timestamps.
- **Local-only Real Hero Export (`backend/samples/private/hero-10dec-recorded.private.json`, generated by `npm run export:hero`):** Exports the normalized `RECORDED` `trainA` (`12367`) & `trainB` (`20801`) `TrainSnapshot` objects (plus optional `alternativeTrain12309`), `observedGapSeconds: 2455`, and verified retrospective outcomes for `[15, 25, 35, 45]` min transfer profiles. Feed `bundle.trainA` and `bundle.trainB` directly into `shared/replay`'s `buildTimeline(trainA, trainB, 'PNBE', requiredMinutes)` for local video recording—never copy `*.private.json` or raw responses into `frontend/` or `fixtures/public/`.
