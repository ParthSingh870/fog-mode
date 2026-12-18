# Fog Mode — B4 Live Monitoring Proof Result Record (Template)

> [!CAUTION]
> **REDACTION MANDATE:** NEVER record `RAILRADAR_API_KEY`, `TELEGRAM_BOT_TOKEN`, `journeyToken`, `x-journey-token`, Telegram `chatId`, binding deep links/codes, personal filesystem paths, or raw RailRadar JSON payloads in this document. Replace identifiers with `[REDACTED]` or non-sensitive IDs (`jrn_...`, `b4_...`).

---

## 1. Run Identification & Window

| Field | Recorded Value |
| --- | --- |
| Proof Date (IST) | `YYYY-MM-DD` |
| Proof Window (IST) | `HH:mm IST` – `HH:mm IST` |
| Campaign Run ID (`b4_...`) | `b4_...` |
| Campaign Cap Configured (`<= 40`) | `40` |
| Train Pair & Corridor | `12367` -> `20801` @ `PNBE` -> `NDLS` |
| Transfer Profile Preset | `extra_mobility` (`45` min) |
| Language / Data Mode | `en` / `LIVE` |
| Outcome Verdict | `PASS_LIVE` / `NO_GO_UNSUITABLE_WINDOW` / `FALLBACK_SIMULATED_OR_RECORDED` / `ABORTED` |

---

## 2. Pre-Flight Check Results

| Check | Result (`PASS`/`FAIL`/`N/A`) | Notes |
| --- | --- | --- |
| `npm run typecheck` | | |
| `npm test` | | Passed count: |
| `npm run test:private` | | Passed count: |
| `npm run test:ddb` | | Passed count: |
| `npm run test:localstack` | | Passed count: |
| `npm run build:lambdas` | | |
| `sam validate --lint --region us-east-1` | | |
| `npm run proof:status` (pre-begin) | | Initial readiness & `liveBlockers`: |
| `npm run proof:status` (scheduler `ENABLED`) | | `workerActivityVerified`: `true/false` (`WATCHDOG#MONITOR`) |
| `npm run scheduler:status` | | Verified `DISABLED` before live run |

---

## 3. RailRadar Quota & B4 Campaign Cap Accounting

| Metric | Before Proof | After Proof | Source |
| --- | --- | --- | --- |
| RailRadar Dashboard Used | `/ 500` | `/ 500` | Manual dashboard check |
| DynamoDB `internalUsed` | `/ 500` | `/ 500` | `proof:status` / `/health` |
| Reserve Floor | `150` | `150` | `>= 150` invariant |
| Usable Remaining | | | `effectiveLimit (350) - used` |
| B4 Campaign Cumulative Attempts (`<= 40` per cycle) | `/ 40` | `/ 40` | `PROOF_CAMPAIGN#B4` (`usedAttempts`, `effectiveAllowance`) |
| Same-Cycle Reopen? (`YES/NO` + Prior Used) | | | Preserved without reset (`cap - usedAttempts`) |
| Breakdown — `preflight` | `0` | | `live:smoke` |
| Breakdown — `monitoring` | `0` | | `sqsWorker` / `LiveRailRadarProvider` |
| Breakdown — `alternatives` | `0` | | `api` / `worker:telegram` |
| Cap / Reserve Breaches Observed | `0` | `0` | Confirm zero |

---

## 4. Preflight Live Smoke (`live:smoke -- --max-requests 2 --transfer 45`) Observation

- **Train A (`12367`, Date `YYYY-MM-DD`):**
  - `sourceUpdatedAt`:
  - `PNBE` Arrival (`scheduled` / `observed` / `predicted`):
- **Train B (`20801`, Date `YYYY-MM-DD`):**
  - `sourceUpdatedAt`:
  - `PNBE` Departure (`scheduled` / `observed` / `predicted`):
- **Evaluated Metrics:**
  - `connectionGapFormatted`:
  - `timeUntilDepartureFormatted`:
  - `marginMinutes`:
  - `totalBufferMinutes`:
  - `risk.level`:
  - `reasons`:
- **GO / NO-GO Decision:** `[GO / NO_GO + brief reason]`

---

## 5. End-to-End Live Monitoring, Alerts, ACK & Alternatives Evidence

- **Journey ID:** `jrn_...` (token redacted)
- **Evaluations Observed (`GET /journeys/:id/history`):**
  - Tick count processed:
  - Duplicate ticks skipped (confirmed in logs):
  - Monotonic risk levels observed:
  - Adaptive polling intervals observed (`nextCheckAt` deltas):
- **Telegram Delivery & Interaction (`[LIVE]` Only if Real Messages Delivered):**
  - Linked via `/start` deep link: `YES / NO`
  - Delivered alert level(s) & `[LIVE]` badge confirmed:
  - Provenance labels accurate (`Actual` vs `Expected`): `YES / NO`
  - `"Got it ✓"` -> `"Acknowledged ✓"` recorded in `SK=ACK`: `YES / NO`
  - `"View Alternatives"` button remained available after ACK: `YES / NO`
  - `"View Alternatives"` returned up to 3 `[LIVE]` alternatives (or honest `NO_FEASIBLE_OPTIONS` / `NO_TRAINS_FOUND`), leaving `ACK` and `status` untouched:
  - Repeat alternatives request served from 600s cache (`cacheHit: true`, `0` upstream requests): `YES / NO`
- **LocalStack & Infrastructure Behavior:**
  - `fog-monitor-1m` ran while active, then paused (`DISABLED`): `YES / NO`
  - `fog-monitor-dlq` depth remained `0`: `YES / NO`
  - `watchdog` heartbeat / last successful tick timestamp:

---

## 6. Post-Proof Lockdown Checklist

- [ ] `npm run scheduler:pause` executed and verified `State: DISABLED`.
- [ ] Mandatory `POST /journeys/:id/stop` executed **before** stopping `apiServer`, and `status === "STOPPED"` confirmed (without substituting `queue:purge`).
- [ ] All worker & local API terminals stopped cleanly (`Ctrl+C`) after `STOP`.
- [ ] `npm run proof:end -- --confirm` executed and verified `status: CLOSED`.
- [ ] `FOGMODE_ENABLE_LIVE_RAILRADAR=false` and `FOGMODE_B4_PROOF=false` restored.
- [ ] Final `npm run proof:status` verified safe inactive/closed state (`exitCode: 0`, `INFRASTRUCTURE_READY`, `verificationSources` reviewed).
- [ ] Remaining monthly usable RailRadar quota verified sufficient for B5 / demo (`>= 200` usable above `150` reserve).
- [ ] Any single-instance pacing (`2200 ms`) wait or `worker:telegram` `operationAttempts=2` lifetime limit hit documented below.

---

## 7. Honest Notes, Anomalies & Limitations Observed

- *(Document any RailRadar `NOT_TRACKED_YET`, stale upstream timestamps, quiet hours, cache behavior, queue lag, or fallback decisions accurately without omitting inconvenient facts.)*
