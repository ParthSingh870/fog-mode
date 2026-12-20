![Fog Mode — Two trains. One connection. AWS Winter Hacks 2026](docs/readme/fog-mode.png)

**Your train is late. Can you still make the connection?** During winter fog in northern India, both trains can lose or recover time. Fog Mode checks both trains and the time you need to change platforms, then suggests when to act.

**Team NeuralNexus** · `React` `TypeScript` `AWS SAM` · Simulated demo · AWS services emulated locally

[Run the replay](#2-try-the-simulated-replay-quick-start) · [Architecture](#7-system-architecture) · [Local AWS proof](#local-proof) · [Evaluation](docs/evaluation-methodology.md) · [Limitations](docs/limitations.md)

## 1. Patna Junction in 60 seconds

**09:33 IST · Simulated replay · SIM-A7 → SIM-B8 at PNBE**

The incoming train arrives 33 minutes late. With luggage, you need **25 minutes** to change trains. The connecting train is running late too.

| What you know at 09:33 | First train only | Fog Mode |
|:---|---:|---:|
| Connecting departure | 09:52 scheduled | 10:16 estimated |
| Time to change trains | 19 min | 43 min |
| Margin after a 25 min transfer | −6 min | +18 min |
| Risk | 🔴 **CRITICAL** | 🟡 **WATCH** |

Fog Mode allows 8 minutes for uncertainty in the departure estimate. That leaves **10 minutes** of margin, right at the WATCH threshold. Check the platform and keep watching for updates.

> **What happened in the simulation?** The second train left at **10:06**, earlier than estimated. The 33-minute gap left **8 minutes to spare** with luggage, but a passenger needing 35 minutes fell **2 minutes short**. These timings cannot confirm whether anyone boarded.

---

## 2. Try the Simulated Replay (Quick Start)

Run the simulated replay from the repository root with Node 22.14.0 and npm 10. No API keys or Docker are needed.

```sh
npm ci
npm --prefix frontend ci
npm --prefix frontend run dev
```

Open [Interactive Replay](http://127.0.0.1:5173/#replay) and compare the two methods as the second train’s departure changes. If Vite prints a different address, append `/#replay` to that address. Stop Vite with Ctrl+C before starting the continuous demo in section 10.

Select **Featured · Patna Junction** and **Luggage**. Move the slider from 08:50 to 09:33 for the comparison above. At the last step, switch to **Senior** to see how the same journey changes.

<details>
<summary>Preview the opening replay screen at 08:50 IST</summary>

![Simulated replay at 08:50 showing the first-train tracker and Fog Mode side by side](docs/readme/replay.png)

</details>

## 3. How Fog Mode Works

<details>
<summary>Transfer profiles, time buffers, alerts and alternatives</summary>

- **Dual-Train Monitoring:** Tracks incoming Train A (`arrival` at interchange `S`) and connecting Train B (`departure` from `S`) jointly with full timezone-aware (`+05:30` IST) timestamp arithmetic.
- **Personalized Transfer Requirements:** Applies passenger mobility profiles (`normal` `15m`, `luggage` `25m`, `family` `30m`, `senior` `35m`, `extra_mobility` `45m`, or `custom` `1–240m`).
- **Uncertainty-Aware Risk Assessment (`shared/engine/evaluate.ts`):** Adds provenance tier uncertainty buffers (`observed = 0m`, `predicted = 3m`, `derived = 8m`, `scheduled = Infinity`), a horizon buffer (`clamp(0, 10, 0.05 * minutesUntilEtaA)`), second-level precision without pre-classification rounding, and post-arrival `ARRIVED_PROGRESS_UNKNOWN` separation (reporting remaining time until departure `timeUntilDepartureMinutes` distinctly from original connection gap, preventing artificial countdown-only risk escalations until departure passes unconfirmed, and handling equal arrival/departure timestamps and exact due-now departures explicitly).
- **Action Window (`frontend/src/ActionWindow.tsx`):** Shows raw vs. buffered margin, the latest safe arrival window before Train A arrives, and remaining departure window once Train A lands.
- **Intelligent Alert Timing (`shared/engine/policy.ts`):** Separates noisy check-by-check risk changes from durable notification decisions using source freshness monotonicity, two-fresh confirmations (`WATCH`, `AT_RISK`, and downward transitions selecting the higher-risk target `worstRecoveryTarget`: `WATCH` improvement after delivered `CRITICAL`/`AT_RISK` warnings, or `SAFE -> SAFE` recovery), immediate urgent escalations (`CRITICAL`, `MISSED_CONFIRMED`), cooldowns, ACK suppression, single post-departure `B_DEPARTED_OUTCOME_UNKNOWN` notices, and delivery-time outbox revalidation.
- **Alternative Train Recommendations (`shared/engine/alternatives.ts`):** Ranks feasible backup trains from the interchange toward `destinationStation` within a 12-hour window, accounting for anchor provenance (`scheduledOnlyBufferMinutes = 15m`) and displaying explicit *"Seat availability not verified"* disclaimers.
- **Data Freshness & Labeling:** Every response and screen is explicitly labeled `LIVE`, `RECORDED`, or `SIMULATED`. Missing or stale data (`> 15` minutes old) fails closed to `UNKNOWN`—never `SAFE`.
- **Interactive Replay (`frontend/src/replay/`):** Reconstructs visible as-of frames step by step with seek/rewind, live profile switching, duplicate-source tests, feed-freeze staleness demos, and interactive notification policy previews.

</details>

## 4. Passenger Journey Examples (`SIMULATED`)

<details>
<summary>Three ways to explore simulated journeys</summary>

> **Example Data Label:** Every demo and local proof below uses deterministic **`[SIMULATED]`** schedules (zero API keys or private upstream records). Private `RECORDED` fixtures remain gitignored pending explicit upstream publication permission.

1. **Continuous `dev:stack` & Fixed `api:demo` (`99201 -> 99202 @ PNBE -> NDLS`, `SIMULATED`):** Seeded by `npm run dev:stack -- --seed` with Luggage profile (`25` min). Starts `SAFE`, deteriorates across two fresh checks into `WATCH`, crosses into `AT_RISK`, and escalates immediately into `CRITICAL` before pausing on the final frame so you can test **"Got it"** (`ACK`), **View alternative trains**, and **Stop monitoring**.
2. **AWS Proof (`npm run aws:proof`, `12367 -> 20801 @ PNBE -> NDLS`, `SIMULATED`):** Evaluates `25m` luggage transfer against a `20m` simulated gap (`-5m` margin -> `CRITICAL`) triggered via a LocalStack EventBridge Scheduler → SQS tick.
3. **Interactive Patna Replay (`#replay`, `SIM-A7 -> SIM-B8 @ PNBE`, `SIMULATED`):** Compares Train-A-only alerts against dual-train Fog Mode evaluation at `09:17 IST` (`CRITICAL` on both) and `09:33 IST` (`CRITICAL` on single-train naive baseline vs `WATCH` when connecting Train B’s delay restores buffer).

</details>

## 5. Risk Levels & Recommended Passenger Actions

| Level | Condition (`pessimisticMargin` in min) | Recommended Action |
|---|---|---|
| **`SAFE`** | `>= 30` | Keep checking for updates before transfer (after A arrives, explanations focus on remaining departure time rather than safety reassurance). |
| **`WATCH`** | `10 <= margin < 30` | Check departure updates and confirm your platform. |
| **`AT_RISK`** | `0 <= margin < 10` | Check platform now and ask station staff about backup options. |
| **`CRITICAL`** | `< 0` (or an overdue departure estimate before arrival) | Confirm departure with station staff immediately and check alternative trains. |
| **`MISSED`** | Observed B departure `<` A arrival | **Estimated:** *"Connection may have been missed"* (remains `ACTIVE`). **Confirmed:** both `observed` -> closes `RESOLVED_MISSED_CONFIRMED`. |
| **`UNKNOWN`** | Stale (`> 15m`), missing, scheduled-only, cancelled, or `B_DEPARTED_OUTCOME_UNKNOWN`. After arrival, an overdue unconfirmed departure with a SAFE or WATCH gap also gives UNKNOWN | Confirm both trains on the official station board or with station staff. Never classified as `SAFE`. |

## 6. Intelligent Notification Policy (`shared/engine/policy.ts`)

<details>
<summary>Confirmation, reminders and acknowledgement rules</summary>

1. **Source Freshness Monotonicity:** Only updates where `!stale` and at least one leg’s `sourceUpdatedAt` strictly advances count as `isFreshUpdate = true`; cached polling reads never confirm escalations or recoveries.
2. **Two-Fresh Confirmation vs. Urgent Escalation:** `WATCH` and `AT_RISK` require `2` consecutive fresh evaluations (`pendingWatchCount`, `pendingAtRiskCount` tracked independently). **`CRITICAL`** notifies immediately (even on time-driven evaluations), and **`MISSED_CONFIRMED`** always notifies immediately.
3. **Per-Level Cooldowns & No Blanket `CRITICAL` Cooldown:** Same-level oscillation at `WATCH`/`AT_RISK` honors a `15`-minute `cooldownMinutes` gate; genuine higher-severity deterioration (including re-deterioration into `CRITICAL`) always bypasses ordinary cooldown.
4. **Max Two `CRITICAL` Reminders Per Active Episode:** Reminders become eligible at `+5` min and `+10` min anchored on `criticalDeliveredAt` (`maxCriticalRemindersPerEpisode = 2`). Intermediate step-downs (`CRITICAL -> AT_RISK/WATCH`) preserve `reminders` so used reminder keys (`REMINDER:ep_k:CRITICAL:1|2`) are never regenerated; counters reset only when the episode closes (`SAFE`) or a new episode opens.
5. **30-Minute `UNKNOWN_NOTICE` Flood Protection & Single Post-Departure Notice:** Emits at most once per uninterrupted `UNKNOWN` period (`unknownNoticeActive`) when `confirmedLevel >= WATCH` or `< 90` min to interchange, enforces a dedicated `30`-minute `unknownCooldownMinutes` cooldown (`lastUnknownNotifiedAt`, retained across temporary fresh updates and `SAFE` closures), and emits `B_DEPARTED_OUTCOME_UNKNOWN` (`departureOutcomeUnknownNotified`) at most **once** after an observed connecting departure. Dashboard risk displays `UNKNOWN` immediately even when repeat notices are suppressed.
6. **Acknowledgement (`SK=ACK`):** *"Got it"* suppresses equal/lower escalations and reminders within that episode, does **not** silence higher escalations (`CRITICAL`, `MISSED_CONFIRMED`) or first `UNKNOWN_NOTICE`, and never marks physical transfer complete.
7. **Confirmed `WATCH` Improvements, `SAFE` Recovery & Outbox Revalidation:**
   - **Confirmed Improvement to `WATCH` (`RECOVERY:<ep>:WATCH:<impSeq>`):** Any **2 consecutive fresh downward updates** below `confirmedLevel` resolve **`worstRecoveryTarget`** (the higher-risk target across those two qualifying updates—so from `CRITICAL`, `WATCH -> WATCH`, `WATCH -> SAFE`, and `SAFE -> WATCH` all resolve `WATCH`, while only `SAFE -> SAFE` resolves `SAFE`). When `worstRecoveryTarget === 'WATCH'` inside an active cycle with `actionableWarningSeq > lastImprovementActionableSeq` and a delivered actionable `CRITICAL`/`AT_RISK` warning checked at confirmation time (without requiring both downward checks to follow delivery), `decide()` emits a non-complacent improvement alert (*"The transfer is still tight"*), keeping `episodeActive = true` and preserving reminders/ACK state. At delivery time, `outboxService.ts` revalidates channel delivery history and suppresses obsolete pending `:WATCH:n` intents if superseded (`SUPPRESSED_BY_SUPERSEDED_IMPROVEMENT`), deteriorated (`SUPPRESSED_BY_LATEST_RISK_DETERIORATION`), expired/stale (`SUPPRESSED_MISSING_OR_STALE_EVALUATION`), departed (`SUPPRESSED_BY_CONNECTING_DEPARTED`), or renewed (`SUPPRESSED_BY_RENEWED_ESCALATION`).
   - **Step-downs & `SAFE` Recovery:** `CRITICAL -> AT_RISK` remains silent; clearing an estimated miss uses `ESTIMATED_MISSED_CLEARED`; `RECOVERY:<ep>:SAFE` fires only on `SAFE` if a non-`UNKNOWN` alert was delivered on the channel (`SENT`), closing the episode (`ep_1 -> ep_2`).
8. **Duplicate Protection:** Logical ticks derive `tick_<YYYY-MM-DDTHH:mm>` from scheduled time (checked against `TICK#` + `claimLease`), and notification outbox intents deduplicate atomically in `TransactWriteCommand`.
9. **`MISSED_ESTIMATED` vs. `MISSED_CONFIRMED`:** Observed B departure while A has fresh `predicted`/`derived` arrival `> B` emits `MISSED_ESTIMATED` (`ACTIVE` + `ESTIMATED_MISSED_CLEARED` if disproved); observed A arrival `> observed B` emits `MISSED_CONFIRMED` and closes monitoring. Both triggering `MISSED_ESTIMATED` and disproving it (`ESTIMATED_MISSED_CLEARED`) strictly require `isFreshUpdate && !stale` (`CACHED_READ_NO_ESTIMATED_MISS` / `CACHED_READ_NO_CLEARANCE` otherwise, preserving confirmed state and `lastRisk`). Equal observed arrival/departure timestamps evaluate to `UNKNOWN` (`B_DEPARTED_OUTCOME_UNKNOWN`).

</details>

## 7. System Architecture

The local proof sends a scheduled tick through a queue, evaluates the connection and stores the alert with the journey update. A separate worker delivers the dashboard alert.

```mermaid
flowchart TD
    A["EventBridge Scheduler · LocalStack"] --> B["SQS · LocalStack"]
    B --> C["Local poller → Lambda-compatible handler"]
    C --> D["Risk and alert rules"]
    D --> E["DynamoDB Local · Journey, history and outbox"]
    E --> F["Outbox worker → Dashboard"]
```

<details>
<summary>Full architecture including data sources, API and optional Telegram delivery</summary>

```mermaid
flowchart TD
    UI["Passenger UI (React 19 + Vite SPA)"] -->|"REST API (Allowlisted Reads + Token Headers)"| API["Lambda-Compatible API Handler (backend/handlers/api.ts)"]
    EB["EventBridge Scheduler (rate 1 min, UTC)"] -->|"MONITOR_TICK JSON"| SQS["SQS Standard Queue + Redrive DLQ (maxReceiveCount=3)"]
    SQS -->|"Local Poller (sqsPoller.ts -> pollSqsOnce)"| MT["Lambda-Compatible Monitor Handler (backend/handlers/monitorTick.ts)"]
    MT --> MS["Monitor Service (monitorService.ts + adaptive polling)"]
    MS -->|"SnapshotCoordinator + Atomic BudgetRepo / ProofRequestGuard"| SP["Providers: SIMULATED | RECORDED | LIVE (RailRadar)"]
    MS -->|"Deterministic Risk & Alert Policy"| ENG["Shared Engine (shared/engine/evaluate.ts + policy.ts)"]
    MS -->|"Atomic TransactWriteCommand (META + ACK check + RISK# + TICK# + Outbox)"| DDB["DynamoDB Single Table (PK/SK, GSI1, ttl)"]
    API --> DDB
    DDB -->|"Sparse GSI1 Pending Intents"| OB["Transactional Outbox Worker (outboxService.ts)"]
    OB --> DS["DashboardSink (DASH# records)"]
    OB -.->|"Optional Opt-In Channel"| TG["TelegramOutboxSink (@FogModeAlertsBot)"]
    TGW["Long-Polling Telegram Worker (telegramWorker.ts)"] -->|"Single-Writer Offset Lease + /start /ack /alt /stop"| DDB
```

</details>

## 8. AWS Architecture & Execution Reality

Fog Mode separates its local development runtime, local AWS emulation proof, and SAM deployment definition:

- **In-Memory Simulated Demo (Modes A–C):** `npm run dev:stack -- --seed` + Vite (`127.0.0.1:3001` / `5173`) and `#replay` run entirely in memory with `SIMULATED` data—zero Docker, AWS emulation, or API keys required.
- **LocalStack & DynamoDB Local Proof (Mode E):** `npm run aws:proof`, `npm run test:ddb`, and `npm run test:localstack` execute real AWS SDK v3 calls against local Docker emulators (`DynamoDB Local` on `127.0.0.1:8000` and `LocalStack` on `127.0.0.1:4566`).
- **SAM Infrastructure Definition:** [template.yaml](template.yaml) defines the serverless stack (`FogModeTable`, `FogMonitorQueue`, `FogMonitorDLQ`, `FogModeApiFunction`, `FogModeMonitorTickFunction`, `FogMonitorSchedule`, `FogMonitorSchedulerRole`) and passes `sam validate --lint --region us-east-1`.
- **Components Implemented Locally:** The Lambda-compatible handlers (`backend/handlers/api.ts` and `backend/handlers/monitorTick.ts`) bundle via `npm run build:lambdas` (`esbuild`) and are invoked locally by the Node HTTP dev/API server and `sqsPoller.ts`. Separate local background workers handle outbox notification delivery (`outboxService.ts`) and Telegram Bot API `getUpdates` polling/commands (`telegramWorker.ts`).
- **Actual AWS Cloud Deployment Status:** **Not deployed.** Fog Mode has not been deployed to a live AWS cloud account; no live cloud API Gateway, Lambda, DynamoDB, SQS, or EventBridge execution or billing has been run.

| AWS Component (`template.yaml`) | Responsibility | Current Execution Reality |
|---|---|---|
| **Amazon EventBridge Scheduler** | Triggers `MONITOR_TICK` (`rate(1 minute)`) with IAM role scoped to target SQS ARN | `template.yaml` declares `State: ENABLED` for AWS deployment; on **LocalStack**, the persistent schedule is kept `DISABLED` (`npm run scheduler:pause`) while `aws:proof` & `test:localstack` create/delete temporary schedules |
| **Amazon SQS + DLQ** | Decouples ticks, enforces visibility timeouts, routes poison ticks after `maxReceiveCount=3` | Executed on **LocalStack** SQS (`pollSqsOnce` worker loop) |
| **AWS Lambda (`nodejs22.x`)** | `FogModeApiFunction` (`api.apiHandler`) & `FogModeMonitorTickFunction` (`monitorTick.monitorTickHandler`) | Bundled via `npm run build:lambdas` (`esbuild`); invoked directly in Node/in-process locally; `sam validate --lint` passes; IAM policies validated structurally (not enforced by LocalStack Community; **not** deployed to AWS Cloud) |
| **Amazon DynamoDB** | Single-table (`PK/SK`, `GSI1` for due journeys & sparse outbox, `ttl`), atomic transactions & budget reserve locks | Executed on **DynamoDB Local** (`127.0.0.1:8000`) |
| **Amazon API Gateway** | REST endpoints & CORS headers (`GET, POST, OPTIONS`), SHA-256 `tokenHash` + header-only auth on mutations/notifications/alternatives | Declared in `template.yaml`; served locally via Node HTTP (`127.0.0.1:3001`) or `sam local start-api` (`127.0.0.1:3000`) |

> See [docs/aws-architecture.md](docs/aws-architecture.md) and [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md) for architecture details and pricing formulas.

## 9. Technology Stack

- **Runtime & Language:** TypeScript (`5.7` root, `~5.9.3` frontend), Node.js `22.12+` in the 22.x series (`22.14.0` verified), Zod `4.6.7`.
- **AWS & Emulation:** `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-sqs`, `@aws-sdk/client-scheduler`, AWS SAM template (`template.yaml`), Docker Compose (`DynamoDB Local`, `LocalStack`).
- **Frontend:** React `19.2`, Vite `7.3.8`, Tailwind CSS `v4.1`, `lucide-react`.
- **Tooling & Testing:** Vitest `5.1.2`, Node built-in `node --test` (`tsx`), `esbuild` `0.25`.

## 10. Quick Start (1-Minute Judge Demo — Zero Docker, Zero Keys, `SIMULATED`)

<details>
<summary>Installation, monitoring, replay and backtesting commands</summary>

**Prerequisites:** Node.js `22.12+` in the 22.x series (`22.14.0` verified) and npm (`v10.x`). Run all commands from the **repository root** (`fog-mode/`). **Zero** Docker containers, AWS credentials, `.env` files, or API keys are required for Modes **A–D**. (`frontend/vite.config.ts` sets `strictPort: true` on `127.0.0.1:5173`, so stop any previous Vite dev server before switching modes.)

### Clean Install (Required Once)
```cmd
npm ci
npm --prefix frontend ci
```

### Mode A — Integrated Continuous Simulated Demo (`99201 -> 99202 @ PNBE -> NDLS`)
Runs the real backend API + monitoring loop + `OutboxService` (`127.0.0.1:3001`) paired with the Vite UI (`127.0.0.1:5173/#setup`).

- **Terminal 1 (Backend + Worker Loop on `http://127.0.0.1:3001`):**
  ```cmd
  npm run dev:stack -- --seed
  ```
- **Terminal 2 (Frontend UI on `http://127.0.0.1:5173`):**
  - *Windows CMD:*
    ```cmd
    set VITE_API_URL=http://127.0.0.1:3001
    set VITE_DATA_MODE=SIMULATED
    set VITE_MONITORING=continuous
    set VITE_ALTERNATIVES=true
    npm --prefix frontend run dev
    ```
  - *PowerShell:*
    ```powershell
    $env:VITE_API_URL='http://127.0.0.1:3001'
    $env:VITE_DATA_MODE='SIMULATED'
    $env:VITE_MONITORING='continuous'
    $env:VITE_ALTERNATIVES='true'
    npm.cmd --prefix frontend run dev
    ```
- Open `http://127.0.0.1:5173/#setup`, keep the prefilled `99201 -> 99202 @ PNBE -> NDLS` (`Luggage`, `25` min), and click **Start monitoring** to watch `SAFE -> WATCH -> AT_RISK -> CRITICAL`, test **Got it** (`ACK`), **View alternative trains**, and **Stop monitoring**, then press `Ctrl+C` in both terminals.

### Mode B — Standalone Interactive Replay (`#replay`, Pure Client-Side)
Open one terminal at the repo root (no backend server required):
```cmd
npm --prefix frontend run dev
```
Open `http://127.0.0.1:5173/#replay` to step through as-of reconstructed timelines, compare **Naive (A only)** vs. **Fog Mode** on **Patna Junction (`SIM-A7 -> SIM-B8`)**, switch mobility profiles, freeze feeds, and test acknowledgement/policy controls.

### Mode C — Fixed Single-Frame Demo (`api:demo` on `127.0.0.1:3002`)
In **fresh** terminals without continuous-mode `VITE_*` variables set (so Vite's built-in `/api/` proxy forwards to `127.0.0.1:3002`):
```cmd
:: Terminal 1
npm --prefix frontend run api:demo

:: Terminal 2
npm --prefix frontend run dev
```
Open `http://127.0.0.1:5173/#setup`, click **Reset demo**, then **Check connection** to inspect the fixed post-arrival `99201 -> 99202` frame (`16:59 IST`).

### Mode D — Synthetic Comparative Backtesting
```cmd
npm run backtest
npm run test:backtest
```
Regenerates `frontend/backtest/results.{json,md}` (`40`-run synthetic study) and runs the `5` backtest/historical/station test suites.

</details>

<a name="local-proof"></a>

## 11. Mode E — Optional Isolated AWS Local Proof (Requires Docker, `SIMULATED`)

The local proof uses temporary resources and simulated data (`12367 -> 20801 @ PNBE -> NDLS`). It needs no `.env`, RailRadar keys, or Telegram credentials. Check the requirements of your LocalStack image before starting Docker.
- **Prerequisite:** Requires Docker Desktop running DynamoDB Local (`http://127.0.0.1:8000`) and LocalStack (`http://127.0.0.1:4566` with `sqs,scheduler`), e.g. `docker compose --profile aws-local up -d` (only if ports `8000`/`4566` are free).
- **Run proof:**
  ```cmd
  npm run aws:proof
  npm run aws:proof -- --json
  ```
- Creates strictly isolated temporary resources (`FogMode_proof_<id>`, `fog-monitor-proof-*`), waits for emulated EventBridge Scheduler → SQS delivery, runs `pollSqsOnce` → `monitorTickHandler` → `DynamoDB` → `Outbox` → `DashboardSink` → in-process API auth (`401`/`401`/`200`) → controlled duplicate replay idempotency, then deletes and verifies absence of every temporary proof resource. See [docs/aws-architecture.md](docs/aws-architecture.md).

## 12. Testing & Verification

<details>
<summary>Test suites, builds, audits and environment requirements</summary>

Run the following reproducible verification commands from the repository root (`fog-mode/`):

| Suite / Command | Scope & Environment Notes |
|---|---|
| `npm run typecheck` | Root TypeScript check (`tsc --noEmit`) |
| `npm test` | Offline backend & shared engine unit/service suite (`1` Windows `EPERM` symlink test in `privateSamplePath.test.ts` skips in non-elevated shells without Developer Mode) |
| `npm --prefix frontend run typecheck` | Frontend TypeScript check (`tsc --noEmit`) |
| `npm --prefix frontend test` | Frontend & backtest suites (unprivileged Windows shells hit `EPERM` on `historical.test.ts` symlink/junction check without Developer Mode) |
| `npm run test:backtest` | Runs `frontend/tests/{backtest,policy-backtest,urgency,historical,stations}.test.ts` (subset of `npm --prefix frontend test`) |
| `npm run test:private` | Private fixture normalisation, hero & alternatives checks (requires gitignored `backend/samples/private/` fixtures) |
| `npm run test:ddb` | DynamoDB Local integration (`dynamoRepo.ddb.test.ts`, `outbox.ddb.test.ts`; requires Docker DynamoDB Local on `127.0.0.1:8000`) |
| `npm run test:localstack` | LocalStack + DynamoDB integration (`localstack.e2e.test.ts`, `awsProof.localstack.test.ts`; requires Docker DynamoDB Local on `127.0.0.1:8000` + LocalStack on `127.0.0.1:4566`) |
| `npm run build:lambdas` | Bundles `dist/lambdas/{api,monitorTick}.js` |
| `npm --prefix frontend run build` | Builds production SPA assets in `frontend/dist/` |
| `sam validate --lint --region us-east-1` | Validates `template.yaml` with AWS SAM CLI |
| `npm audit` & `npm --prefix frontend audit` | Dependency vulnerability checks |

</details>

## 13. Comparative Evaluation Methodology & Trade-Offs

Fog Mode evaluates three strictly separated evidence streams documented in **[docs/evaluation-methodology.md](docs/evaluation-methodology.md)**:
1. **Synthetic Benchmarks (`SIMULATED`):** `40`-run benchmark (`8` scenarios × `5` profiles in [docs/backtesting.md](docs/backtesting.md) & [frontend/backtest/results.md](frontend/backtest/results.md)) plus a separate `50`-run timing study ([frontend/dev/backtest/urgency.md](frontend/dev/backtest/urgency.md)). **Trade-offs & Coverage Limits:** Phase 4 confirmation filtering reduced warnings on eventually feasible runs (`13/19 -> 11/19` and `8/12 -> 6/12` `>= 10m` spare), at the cost of missing `4/16` infeasible runs vs. `2/16` for immediate Fog Mode in the `40`-run study (`50` vs. `39` total decisions with unacknowledged reminders). Neither static dataset triggers a confirmed improvement transition resolving to `WATCH` (`0` occurrences); B7.2/B7.2A confirmed `WATCH` improvements are verified separately via dedicated `policy.test.ts` and `outboxService.test.ts` suites.
2. **Observed Historical Transfer Feasibility (`RECORDED`):** Offline manifest/timestamp ground-truth verification (`historical-cli.ts`).
3. **Assumption-Based Historical Reconstruction (`--reconstruct`):** Constant-delay sensitivity check without archived forecasts; private counts/records remain unpublished pending provider terms.

## 14. Reliability & Failure Handling

- **Concurrency & Idempotency:** Exclusive journey `leaseToken` fencing, deterministic `tick_<YYYY-MM-DDTHH:mm>` markers (`TICK#`), atomic DynamoDB `TransactWriteCommand` (`META` + `SK=ACK` `ackVersion` check + `RISK#` + `TICK#` + sparse `GSI1` `OUTBOX_PENDING` outbox), and outbox delivery claim tokens with bounded retry backoff (`15s`, `60s`, `300s`).
- **DLQ & Crash Recovery:** Failed SQS batches stay undeleted for retry and route to `fog-monitor-dlq` after `3` failed receives (`localstack.e2e.test.ts`).
- **Quota Fail-Closed Guards:** `BudgetRepo` protects `150` monthly reserve requests before any live HTTP attempt (`requireSynced: true`, `0` automatic retries on `401`/`403`/`429`/`3xx`), and `ProofRequestGuard` enforces cumulative `<= 40` campaign caps.

## 15. Known Limitations

Key limitations include unofficial crowdsourced RailRadar telemetry, strict `500`-request monthly API quota, heuristic transfer allowances and buffers, absence of seat/fare/PNR checks or runtime weather telemetry, local Docker/Node execution vs. cloud deployment, halt-gap assumptions in historical reconstruction, and unprivileged Windows symlink restrictions. See the full breakdown in **[docs/limitations.md](docs/limitations.md)**.

## 16. Repository Structure

<details>
<summary>Browse the project folders</summary>

```text
fog-mode/
├── shared/               # Browser- and Node-safe domain types & pure engine (evaluate, policy, polling, alternatives, messages)
├── backend/              # Handlers (api, monitorTick), repositories (DynamoDB + InMemory), services, workers, dev stack
├── frontend/             # React 19 + Vite UI (Setup, Monitor, ActionWindow, Alternatives, Replay) & dev backtest suite
├── backtest/             # Root backtest delegation script (run.ts)
├── scripts/              # Bootstrap, aws:proof, scheduler/budget/proof controls, fixture collector, Telegram manual check
├── docs/                 # Architecture, algorithm, API contract, limitations, evaluation methodology, runbooks, notes
├── template.yaml         # AWS SAM serverless template (Lambda, API Gateway, DynamoDB, SQS/DLQ, EventBridge Scheduler)
└── docker-compose.yml    # Local DynamoDB Local & LocalStack services
```

</details>

## 17. Documentation Index

- [docs/algorithm.md](docs/algorithm.md) — Risk evaluator, Phase 4A/B6.1 alert policy, transactional outbox & backup alternatives math
- [docs/api-contract.md](docs/api-contract.md) — HTTP endpoints, schemas, authorization model & Telegram bot commands
- [docs/aws-architecture.md](docs/aws-architecture.md) — Event-driven AWS-compatible architecture & `aws:proof` guide
- [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md) — Workload formulas & AWS pricing verification links
- [docs/evaluation-methodology.md](docs/evaluation-methodology.md) — Synthetic, observed feasibility & historical reconstruction boundaries
- [docs/backtesting.md](docs/backtesting.md) & [frontend/backtest/results.md](frontend/backtest/results.md) — `SIMULATED` benchmark analysis
- [docs/limitations.md](docs/limitations.md) — Data, scope, runtime, AWS emulation & historical caveats
- [docs/frontend.md](docs/frontend.md) & [docs/frontend-handoff.md](docs/frontend-handoff.md) — Frontend modes & API integration guide
- [docs/replay.md](docs/replay.md) — As-of station reconstruction & replay contract
- [docs/live-proof-runbook.md](docs/live-proof-runbook.md) — Controlled live RailRadar + Telegram campaign procedure
- [scripts/README.md](scripts/README.md) — Operational CLI script reference
- [docs/engineering-notes.md](docs/engineering-notes.md) & [docs/TEAM_ROADMAP.md](docs/TEAM_ROADMAP.md) — Engineering log & team ownership

## 18. Team Contributions (Team NeuralNexus)

- **Parth Madhav Singh:** Backend and AWS architecture (`template.yaml`, Lambda handlers, DynamoDB single-table persistence, transactional outbox), shared risk engine & alert policy (`shared/engine/**`), Telegram integration (`@FogModeAlertsBot`), data collection/validation & RailRadar budget/campaign guards, alternative-train backend, `npm run aws:proof` infrastructure proof, dependency security upgrades, and cross-branch integration.
- **Nilesh:** Passenger React UI (`Setup`, `Monitor`, `ActionWindow`, `AlternativesPanel`), interactive as-of `Replay` engine and scenarios, comparative synthetic backtesting & timing studies (`frontend/dev/backtest/**`), historical collector validator/CLI, responsive mobile UI, and frontend-backend API integration.
- **Both (Parth & Nilesh):** Cross-review across PRs, end-to-end integration testing, honesty & limitation reviews, and hackathon demonstration preparation.

## 19. AI-Assisted Development Disclosure

AI coding assistants (**Gemini via Antigravity**, **Claude**, **ChatGPT**, and **OpenAI Codex**) were used during planning, implementation drafting, independent code review, and documentation verification. The risk and notification rules run in TypeScript without an LLM at runtime. See section 12 for reproducible verification commands.

## 20. Data Sources & Attribution

- **RailRadar (`api.railradar.in`):** Independent crowdsourced Indian Railways telemetry provider used for optional live status and route lookups (private raw data excluded from git; publication terms unconfirmed).
- **Telegram Bot API:** Optional notification & interactive inline button delivery (`@FogModeAlertsBot`).
- **AWS Emulation & SDKs:** Official AWS SDK v3 for JavaScript, AWS SAM CLI, Amazon DynamoDB Local, and LocalStack Community.
- **Weather Attribution:** Open-Meteo historical endpoint access was tested during pre-event preparation; weather ingestion is not wired into the application runtime.
