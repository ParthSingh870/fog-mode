# Fog Mode — Known Limitations & Evidence Boundaries

This document records the technical, operational, data, and evaluation limitations of Fog Mode as implemented on branch `backend-b7` (AWS Winter Hacks 2026).

---

## 1. Railway Data Provider & Upstream Dependency

- **Unofficial Data Source:** Fog Mode consumes railway telemetry from **RailRadar** (`/v1/trains/{number}/live` and `/v1/trains/between`), an independent crowdsourced data provider—not official Indian Railways / NTES feeds.
- **Freshness & Coverage Dependency:** Live risk classification depends directly on upstream `lastUpdatedAt` freshness and station stop updates. Missing timestamps (`MISSING_SOURCE_FRESHNESS`), stale updates exceeding the `15`-minute threshold (`STALE_DATA`), unconfirmed scheduled-only legs (`NOT_TRACKED_YET`), or expired predictions (`EXPIRED_PREDICTION`) fail closed to `UNKNOWN` rather than projecting confidence or returning `SAFE`.
- **Adaptive Polling vs. 15-Minute Freshness Window:** In `LIVE` mode, `computeAdaptivePolling()` (`shared/engine/polling.ts`) schedules eligible lower-risk journeys (`SAFE`, `WATCH`, or `UNKNOWN`) every `30` minutes (`60 < t <= 180` min until interchange) or `60` minutes (`t > 180` min)—whereas `AT_RISK`, `CRITICAL`, and `MISSED_ESTIMATED` journeys use a `5`-minute base interval—before any low-budget doubling when usable RailRadar quota drops below `25%`. Meanwhile, `projectAuthoritativeRisk()` (`backend/services/journeyService.ts`) and `ENGINE_CONFIG.defaultStaleThresholdMinutes` (`shared/engine/config.ts`) mark source evidence stale after `15` minutes. Consequently, the dashboard/API may project `UNKNOWN` (`STALE_DATA`) between scheduled updates even while background monitoring is healthy and awaiting its next poll.
- **Rate Limits & Monthly Quota:** Current free-tier RailRadar access is capped at **`500` requests per monthly billing cycle** (`14th`-day reset cycle by default) and `30` requests/minute. Fog Mode enforces a hard **`150`-request protected reserve floor** (`350` usable requests), atomic pre-request DynamoDB reservations (`BudgetRepo`), optional B4 proof caps (`<= 40`), per-instance `2200 ms` pacing (`InstanceRequestPacer`, not synchronized across separate OS processes), `10`-minute (`600 s`) route caching, and `60 s` per-journey alternatives refresh cooldowns. Once usable quota is exhausted, live monitoring and alternatives fail closed (`API_BUDGET_PROTECTED` / `BUDGET_PROTECTED`).
- **Midnight Alternative Coverage:** Live `/v1/trains/between` searches default to `maxUpstreamRequests = 1` per refresh (`2` only when a `12`-hour horizon crosses midnight IST and the first date yields zero feasible options). When capped, the response explicitly sets `partialCoverage: true` and lists `unsearchedDates`.

---

## 2. Scope & Domain Simplifications

- **No Guaranteed Boarding or Outcomes:** Passing `connectionGapMinutes >= requiredTransferMinutes` or receiving `SAFE` indicates temporal feasibility under current estimates—it does **not** verify physical boarding, platform congestion, footbridge accessibility, coach position, or operational changes after the last observation.
- **Passenger Transfer Profiles Are Project Assumptions:** Preset transfer times (`normal = 15`, `luggage = 25`, `family = 30`, `senior = 35`, `extra_mobility = 45` minutes, plus `custom` `1–240` min) are project planning allowances, not measured station walking surveys.
- **Thresholds & Uncertainty Buffers Are Heuristics:** Risk cutoffs (`SAFE >= 30`, `WATCH >= 10`, `AT_RISK >= 0`, `CRITICAL < 0` pessimistic minutes), provenance tier buffers (`observed = 0`, `predicted = 3`, `derived = 8`, monitoring `scheduled = Infinity`, backup ranking `scheduled = 15` minutes), horizon scaling (`clamp(0, 10, 0.05 * minutesUntilEtaA)`), and policy timings (`2` fresh checks for `WATCH`/`AT_RISK`/recovery, `15m` boundary cooldown, `5m`/`10m` CRITICAL reminders, `30m` `UNKNOWN` cooldown) are deterministic heuristics—not official railway standards.
- **No Booking, Fares, Seat Availability, or PNR:** The free RailRadar tier does not provide seat inventory, ticket prices, PNR status, or booking. Every alternatives response carries an explicit disclaimer: *"Seat availability not verified. Book on the official railway platform."*
- **Weather Context Is Not Implemented & Not Causal:** Historical Open-Meteo weather connectivity was checked during early preparation, but live/UI weather chips remain unimplemented (deferred). Even where fog weather correlates with winter delays, weather data does not establish delay causation for an individual train.
- **Post-Arrival Uncertainty & UI Headline Scope:** Once incoming Train A has an `observed` arrival (`ARRIVED_PROGRESS_UNKNOWN`), the evaluator cannot observe whether the passenger is still on the footbridge or already at the connecting platform unless explicit confirmation is supplied. While B7.1 engine explanations (`shared/engine/messages.ts`) and `ActionWindow.tsx` always present remaining departure time and urge prompt verification when little time remains, `Monitor.tsx` maps top-level `<h1>` guidance directly from `evaluation.level` (`'Connection looks comfortable'` when buffered gap stays `SAFE`).

---

## 3. Data Mode & Runtime Environment Boundaries

- **Strict `SIMULATED | RECORDED | LIVE` Separation:** Every payload and UI card carries its explicit `DataLabel`. The system never silently falls back from `LIVE` to `RECORDED` or `SIMULATED`. Public judge demos (`npm run dev:stack`, Replay, `npm run aws:proof`) run exclusively on `SIMULATED` inputs.
- **Local AWS Emulation vs. Cloud AWS Deployment:**
  - `template.yaml` defines AWS SAM serverless resources (`FogModeTable`, `FogMonitorQueue`, `FogMonitorDLQ`, `FogModeApiFunction`, `FogModeMonitorTickFunction`, `FogMonitorSchedule`, `FogMonitorSchedulerRole`) and passes `sam validate --lint` plus structural tests (`backend/infrastructure/template.test.ts`).
  - All executed AWS proofs (`npm run aws:proof`, `npm run test:ddb`, `npm run test:localstack`, B4 local proof) run against **local Docker emulators** (`DynamoDB Local` on `127.0.0.1:8000`, `LocalStack Community` on `127.0.0.1:4566`) with local Node workers (`sqsWorker.ts`, `outboxWorker.ts`, `telegramWorker.ts`) invoking the Lambda-compatible handlers directly.
  - **No production AWS cloud deployment exists today:** API Gateway custom domains, WAF, SSM SecureString parameter injection, CloudWatch alarms, and live cloud AWS billing/latencies have not been deployed or measured. Illustrative cost formulas in [docs/aws-cost-estimate.md](./aws-cost-estimate.md) require external regional rate verification.
- **Local Availability & Client State Limitations:**
  - When run locally, monitoring halts if the local Node workers (`sqsWorker`, `outboxWorker`, `telegramWorker`) or Docker containers stop or the host sleeps.
  - Browser reloads clear in-memory `token` / UI controls (`Monitor`), though server-side monitoring continues until `POST /journeys/:id/stop` or monitoring deadline expiry (`+180` min post-departure / `48h` fallback).
  - Unauthenticated read endpoints (`GET /journeys/:id`, `/risk`, `/history`) intentionally return allowlisted public journey metadata by `journeyId` without requiring the bearer token (noted as an authorization boundary to tighten with owner/signed-read tokens before multi-tenant public cloud deployment).
- **Telegram Delivery Boundaries:**
  - Telegram alerts (`@FogModeAlertsBot`) are optional (`DashboardSink` always operates locally without keys).
  - Local ingestion uses continuous single-writer `getUpdates` long polling (`telegramWorker.ts`); `backend/handlers/telegramPoller.ts` exists as an unwired Lambda helper wrapper. Cloud deployment should wire an API Gateway webhook with secret-token validation or scheduled polling.
  - Database outbox locks (`NOTIF#`) prevent duplicate internal claims, not guaranteed exactly-once delivery across arbitrary network drops before Telegram ack.

---

## 4. Historical & Backtest Limitations

- **No Archived Forecast Timelines:** Final RailRadar train responses contain completed actual station times—**not** archived earlier `predictedArrival`/`predictedDeparture` estimates or historical `lastUpdatedAt` timelines.
- **Constant-Delay Reconstruction Proxy (`--reconstruct`):** Offline historical modeling projects arrival/departure via `scheduled + latest_upstream_observed_delay` (`derived`, clamped `>= 0` for Train B), discards pre-window observations before `anchor - 60m`, assumes zero publication/retrieval lag (`fetchedAt === sourceUpdatedAt`), and cuts off at `anchor - 5m`. This tests policy/evaluator consistency on derived estimates—**it does not measure live upstream prediction accuracy**.
- **Halt-Based Staleness Artifacts:** Without continuous intermediate GPS pings in completed responses, `sourceUpdatedAt` advances only at upstream halts, causing inter-station travel gaps `> 15` minutes to register `STALE_DATA -> UNKNOWN`.
- **Absence of Simulated Acknowledgements in Scoring:** Scored benchmark/reconstruction comparisons run without interactive user ACKs (`ack: undefined`), causing unacknowledged `CRITICAL` journeys to fire automatic reminders.
- **Limited Diversity & Private Publication Hold:** Private historical data stems from a single targeted winter campaign and corridor pair (`12367 -> 20801 @ PNBE`), with repeated profile presets (`15/25/30/35/45` min) evaluated on correlated dates. Public sharing of raw responses or derived private counts remains withheld pending explicit provider permission.

---

## 5. Alerting Trade-Offs & Testing Environment

- **Alert Policy Benchmark Coverage:** Requiring `2` consecutive fresh evaluations for `WATCH`, `AT_RISK`, and downward transitions (`worstRecoveryTarget` — confirming `WATCH` improvement across `WATCH`/`SAFE` pairs or `SAFE` recovery across `SAFE -> SAFE`) filters single-poll glitches and transient jitter, at the cost of delaying `WATCH`/`AT_RISK` notifications by one fresh update (or missing narrow decision windows near cutoff). Conversely, `CRITICAL` and `MISSED_CONFIRMED` escalate immediately to prioritize passenger safety. Neither the `40`-run synthetic benchmark nor the `50`-run timing study exercises an improvement transition resolving to `WATCH` (`0` triggered improvements in those datasets); B7.2/B7.2A confirmed `WATCH` improvement behavior and delivery-time suppression are verified separately in unit/outbox regression suites (`shared/engine/policy.test.ts`, `backend/services/outboxService.test.ts`).
- **Staleness vs. Uncertainty Silence:** A `30`-minute `UNKNOWN_NOTICE` cooldown prevents intermittent-halt outage spam while still permitting one reminder if a new outage persists past `30` minutes—meaning extended multi-gap journeys can still see multiple outage notices across long delays.
- **Telegram delivery:** Retries are bounded. A temporary outage or an UNKNOWN update can prevent delivery of a critical alert. Telegram reminders require a delivered critical alert on that channel. Check the dashboard as well.
- **Polling after departure:** Monitoring can continue through the configured observation window even after departure is recorded. These checks may consume provider quota. Stop monitoring when further updates are unnecessary.
- **Windows Unprivileged Symlink Restriction (`EPERM`):** Standard non-elevated Windows shells block `fs.symlinkSync()` without Developer Mode or Administrator privileges, causing `1` skipped OS symlink containment test in `backend/services/privateSamplePath.test.ts` and `1` failure in `frontend/tests/historical.test.ts` (`private IO: reject traversal, linked directories, public destinations and overwrites`) unless run elevated/Developer Mode or on Linux/macOS.
