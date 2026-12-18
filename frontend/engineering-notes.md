# Frontend engineering notes

## M5B — B1 continuous integration (supersedes earlier monitoring notes)

- [Startup](./README.md#continuous-simulated-monitoring-m5b) uses the real loopback B1 service. Continuous SIMULATED reads run four seconds after each completed batch. Fixed simulation never polls. The demo clock comes from server evaluations; browser time is used for the initial IST date, not train freshness. The internal pause flag is not public. Six checks are explanatory copy, never a client termination condition.
- [Monitor reads](./src/monitoring.ts) keep the complete risk response together. If summary and risk refer to different assessments the policy label is withheld. Older risk reads cannot override newer evaluations. History is the latest 100 public evaluations; intent is not delivery. Only protected records supply dashboard text and acknowledgments. The stop action pauses polling and requires a terminal response. One final read refreshes both histories.
- Privacy coordination for Parth: summary, risk and transition history (including routing, lifecycle, linkage and decision metadata) are readable by journey ID without a token. Review authorization and CORS before public deployment. Avoid seeded CLI output in recordings because the backend can print a seed token. The UI retains credentials only in memory; no reload recovery endpoint exists. Mock bindings preserve simulated expiry and never launch a bot.
- No alternatives route in B1. No live railway or actual Telegram delivery verification.

## M5A (historical)

- The current [router](../backend/handlers/api.ts) implements health, creation, risk, notifications, acknowledgment, stop and Telegram link renewal. The latter four require header authentication. No journey-detail, risk-history, alternatives, station or train search route exists yet. PNBE is named from the documented example. No station search is implied.
- [Client](./src/api.ts): the one-time token stays in a private in-memory map keyed by the original summary. No storage, query credentials, raw error text or automatic POST retries. The server has no session recovery route. A lost response can leave a created journey; coordinate idempotency with Parth. Only a passenger click can open a validated Telegram link, with a separate expiring binding code, not journey credentials. Creation uses telegramLinkExpiresAt; renewal uses expiresAt and expiresInSeconds. No polling endpoint confirms binding. Mock links never open.
- [Continuous checks](./src/monitoring.ts): risk and health are public reads. The protected notifications page supplies lifecycle status, dashboard records and ACK state. No client interval is returned; wait 60 seconds after a completed batch, not the worker's nextCheckAt. Pause when hidden or acting; abort on exit. An estimated miss is not terminal. Worker health is not proof of fresh observations. Got it targets an existing notification key, not a dashboard risk estimate.
- No B1 dev:stack, team roadmap or frontend handoff is present in this checkout. Port 3001 alone cannot advance the simulation. Verify the worker clock, mock flag and alert progression with Parth when available. Fixed port 3002 is a separate single check. No live provider or Telegram delivery was tested.

## M1 (historical)

## Request path

- [App](./src/main.tsx) manages hash navigation, form state and the current public journey summary in memory. [Setup](./src/Setup.tsx) uses shared profile minutes. [Validation](./src/journey.ts) preserves leading zeros, checks calendar dates and sends explicit minutes only for Custom. The UI restricts train numbers to digits and station codes to alphanumerics; the backend string schema is more permissive.
- [API client](./src/api.ts) calls POST `/journeys`, then GET `/journeys/:id/risk`. Backend service types are type-only imports. The browser does not import the server runtime or calculate risk. It checks journey identity, source and response consistency, uses a 10-second timeout, and does not retry creation automatically or switch data modes on failure.
- [Monitor](./src/Monitor.tsx) maps the returned level to text and an icon, not to a new severity or alert decision. It uses remaining departure time after arrival, otherwise the connection gap. Departure does not prove whether the passenger boarded. Age is measured at evaluation, not at page view.
- Only LIVE schedules another risk read after 60 seconds on success, except for a confirmed MISSED. Estimated misses remain revisable. Hiding the tab cancels the live read and timer; returning triggers a fresh read. Leaving Monitor cancels outstanding work. Failed checks offer manual retry. These reads do not schedule railway acquisition.

## Why a local harness?

The stock API reads snapshots, not a provider. Separate in-memory processes cannot share them. The [demo setup](./dev/demo.ts) loads the named AT_RISK_FIRST_FRESH frame through ScenarioProvider and injects the same simulated clock into cache operations and the real API handler. The [loopback transport](./dev/server.ts) serves it without private samples, live providers or a worker. Restarting clears journeys. Fixed time is intentional: advancing wall time would invalidate this demonstration.

The [offline tests](./tests/frontend.test.ts) substitute HTTP transport for in-process handler calls and test error paths separately. Expected levels in assertions are regression checks, not responses supplied to passengers.

## Integration limits and risks

- **Start monitoring** is a single assessment in the demo. It does not start a worker, advance time or send alerts. A journey created successfully is not evidence of worker health. The stock API can report a missing worker even when HTTP requests succeed.
- Reload loses the selected journey. Leaving the page does not stop a backend journey. A cancelled POST may already have succeeded. The one-time token and Telegram link arrive in the HTTP response but are not saved by the app. Do not share network captures. Coordinate token lifecycle, stop and acknowledgement before enabling persistent monitoring.
- Only health, creation and risk routes were implemented at M0. Journey retrieval, search, alternatives, history, replay and notification controls are not integrated. Advice to check backups is not an in-app train recommendation. RECORDED refers to reconstruction, not historical live predictions. LIVE and RECORDED were not verified end to end.
- The simulated setup hint describes the bundled fixed scenario, not arbitrary external simulation servers. Do not use this local harness as a public service. Keep credentials and private railway files out of browser assets and Vite variables.
- M1 owns only frontend files. Coordinate changes to service types, scenario exports, data contracts or replay module ownership with the backend developer.

## M2 — deterministic assessment replay

[Replay](./src/replay/engine.ts) accepts a scenario, a passenger profile and a clock with `now(): string` (ISO timestamp with offset). It samples the clock once, then rebuilds the timeline through that instant, including a final evaluation there. Seeking backwards retains no state. [Scenario data](./dev/replayScenarios.ts) uses the existing Node-only demo factory; pass its plain output to the browser-safe engine, not the factory itself. No historical data is included.

- Inputs are complete SIMULATED snapshots, not patches. The producer must supply only information actually available at receipt (`fetchedAt`). Future predictions and schedules are legitimate; observed events and source updates after receipt are rejected. A delayed older source revision cannot replace a newer known one. Equal-time updates are batched, with input order breaking revision ties.
- Each train advances independently. Ticks reuse the last snapshots without refreshing their timestamps. The shared evaluator runs in live **freshness** mode with simulated time, not live acquisition. Its risk evaluation carries provenance, ages, margins and reasons. A missing train is null in the frame.
- The evaluator also computes the naive comparison using the same visible A estimate and B schedule. It is null without those inputs. This comparator ignores B updates and freshness by design; it is not passenger guidance. Run the profiles scenario once per passenger setting.
- No standalone teammate alert policy was available. Frames contain assessments, not notification decisions or delivery claims. The shared ReplayFrame requires a policy decision, so M2 uses a frontend-only AssessmentFrame until integration is agreed. UI and backtesting are out of scope.

Focused checks from the frontend directory: `node --import tsx --test --test-timeout=10000 tests/replay.test.ts` and `npm.cmd run typecheck`.

## M4A.1 — Phase 4 compatibility (88f1832)

- The upstream lifecycle expanded from 4 to 12 receipts. Array positions no longer identify the same events. The standalone demo uses the fresh 16:59 receipt: 17:21 minus 16:50 gives a 31-minute gap and 22 minutes remain. Subtracting the 3-minute prediction buffer gives margins of +3 for luggage and −12 for custom 40. No thresholds changed.
- The profiles branch deliberately retains the merged fresh/cached pair. At 16:55 the 16:53 prediction is two minutes old. Its 54-minute gap is not the 49 minutes left. At the 17:05 scoring cutoff, 39 minutes remain. The two missed warnings and independent simulated endings are recorded in [results](./backtest/results.md). No later updates from the separate lifecycle are borrowed.
- The lifecycle experiment uses eight receipts through 17:09 and one 17:10 cutoff tick. Its independent 17:13 departure applies to this truncated branch, not the longer interactive recovery path. Compared with M4, the lifecycle adds five checks and profiles adds one per preset: (5 + 1) × 5 = 30 additional checks per method.
- The Phase 4 policy exists but is not scored. WATCH is a non-warning in the M4 benchmark even if a policy could notify. The adapter now distinguishes estimated from confirmed misses. Neither establishes passenger boarding.
- Documentation discrepancy for the backend owner: the algorithm text lists a six-minute derived buffer; ENGINE_CONFIG uses eight. No benchmark fixture here uses derived times. No shared files were changed.
