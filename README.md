# Fog Mode — Connection Intelligence

Fog Mode tracks both trains in a connection and tells passengers when to act. A late first train may still leave enough time if the second train is delayed too.

Built by **Team NeuralNexus** for **AWS Winter Hacks 2026**.

**Try the simulated replay** from the repository root with Node 22.14.0 and npm 10. No API keys or Docker are needed.

```sh
npm ci
npm --prefix frontend ci
npm --prefix frontend run dev
```

Open [Interactive Replay](http://127.0.0.1:5173/#replay) and compare the two methods as the second train’s departure changes. If Vite prints a different address, append `/#replay` to that address. Stop Vite with Ctrl+C before starting the continuous demo in section 10.

---

## 1. Real-World Problem

During winter fog across Northern India, long-distance trains frequently lose or recover time across multi-hour runs. When a passenger transfers from an incoming train onto a connecting train at a junction, ordinary railway trackers give rolling delay figures in isolation—forcing travelers to guess in the middle of the night whether they are still safe, need to rush across platforms, or should book an alternative train before it sells out or departs.

---

## 2. Why Tracking Only One Train Is Insufficient

Monitoring only incoming Train A breaks in both directions:
- **False Panic:** If Train A is 40 minutes late, a single-train tracker warns the connection is lost—even when connecting Train B is *also* 40 minutes late and the true transfer window remains intact.
- **False Reassurance:** If both trains have raw margin on paper, stale updates, predicted (rather than observed) arrival times, or a passenger’s physical mobility needs (e.g., family luggage or senior assistance) still turn a narrow gap into a missed connection.

---

## 3. How Fog Mode Works

- **Dual-Train Monitoring:** Tracks incoming Train A (`arrival` at interchange `S`) and connecting Train B (`departure` from `S`) jointly with full timezone-aware (`+05:30` IST) timestamp arithmetic.
- **Personalized Transfer Requirements:** Applies passenger mobility profiles (`normal` `15m`, `luggage` `25m`, `family` `30m`, `senior` `35m`, `extra_mobility` `45m`, or `custom` `1–240m`).
- **Uncertainty-Aware Risk Assessment (`shared/engine/evaluate.ts`):** Adds provenance tier uncertainty buffers (`observed = 0m`, `predicted = 3m`, `derived = 8m`, `scheduled = Infinity`), a horizon buffer (`clamp(0, 10, 0.05 * minutesUntilEtaA)`), second-level precision without pre-classification rounding, and `ARRIVED_PROGRESS_UNKNOWN` post-arrival checks (time left until departure, never assuming the passenger has crossed platforms unless explicitly confirmed).
- **Action Window (`frontend/src/ActionWindow.tsx`):** Shows raw vs. buffered margin, the latest safe arrival window before Train A arrives, and remaining departure window once Train A lands.
- **Intelligent Alert Timing (`shared/engine/policy.ts`):** Separates noisy check-by-check risk changes from durable notification decisions using source freshness monotonicity, two-fresh confirmations, immediate urgent escalations, cooldowns, ACK suppression, and recovery gating.
- **Alternative Train Recommendations (`shared/engine/alternatives.ts`):** Ranks feasible backup trains from the interchange toward `destinationStation` within a 12-hour window, accounting for anchor provenance (`scheduledOnlyBufferMinutes = 15m`) and displaying explicit *"Seat availability not verified"* disclaimers.
- **Data Freshness & Labeling:** Every response and screen is explicitly labeled `LIVE`, `RECORDED`, or `SIMULATED`. Missing or stale data (`> 15` minutes old) fails closed to `UNKNOWN`—never `SAFE`.
- **Interactive Replay (`frontend/src/replay/`):** Reconstructs visible as-of frames step by step with seek/rewind, live profile switching, duplicate-source tests, feed-freeze staleness demos, and interactive notification policy previews.

---

## 4. Passenger Journey Example (`Bhagalpur -> Patna -> New Delhi`, `SIMULATED`)

> **Example Data Label:** All timings below illustrate deterministic **`[SIMULATED]`** walkthroughs (`12367` Vikramshila Express from Bhagalpur → `PNBE` Patna Jn → `20801` to `NDLS` New Delhi, Luggage profile `25` min). Private real `RECORDED` fixtures are kept gitignored pending explicit upstream publication permission.

1. **Continuous `dev:stack` (`SIMULATED`) Progression:** Starts `SAFE`, deteriorates across two fresh checks into `WATCH`, crosses into `AT_RISK`, and escalates immediately into `CRITICAL` before pausing on the final frame so the user can test **"Got it"** (`ACK`), **View alternative trains**, and **Stop monitoring**.
2. **AWS Proof (`npm run aws:proof`, `SIMULATED`):** Evaluates `12367 -> 20801 @ PNBE -> NDLS` with `25m` required transfer against a `20m` simulated gap (`-5m` margin -> `CRITICAL`) triggered via a genuine LocalStack EventBridge Scheduler → SQS tick.
3. **Interactive Patna Replay (`#replay`, `SIMULATED`):** Compares Train-A-only alerts against dual-train Fog Mode evaluation at `09:17 IST` (`CRITICAL` on both) and `09:33 IST` (`CRITICAL` on single-train naive baseline vs `WATCH` when connecting Train B’s delay restores buffer).

---

## 5. Risk Levels & Recommended Passenger Actions

| Level | Condition (`pessimisticMargin` in min) | Recommended Action |
|---|---|---|
| **`SAFE`** | `>= 30` | Keep checking for updates before transfer. |
| **`WATCH`** | `10 <= margin < 30` | Check departure updates and confirm your platform. |
| **`AT_RISK`** | `0 <= margin < 10` | Check platform now and ask station staff about backup options. |
| **`CRITICAL`** | `< 0` | Confirm departure with station staff immediately and check alternative trains. |
| **`MISSED`** | Observed B departure `<` A arrival | **Estimated:** *"Connection may have been missed"* (remains `ACTIVE`). **Confirmed:** both `observed` -> closes `RESOLVED_MISSED_CONFIRMED`. |
| **`UNKNOWN`** | Stale (`> 15m`), missing, scheduled-only, cancelled, or `B_DEPARTED_OUTCOME_UNKNOWN` | Confirm both trains on the official station board or with station staff. Never classified as `SAFE`. |

---

## 6. Intelligent Notification Policy (`shared/engine/policy.ts`)

1. **Source Freshness Monotonicity:** Only updates where `!stale` and at least one leg’s `sourceUpdatedAt` strictly advances count as `isFreshUpdate = true`; cached polling reads never confirm escalations or recoveries.
2. **Two-Fresh Confirmation vs. Urgent Escalation:** `WATCH` and `AT_RISK` require `2` consecutive fresh evaluations (`pendingWatchCount`, `pendingAtRiskCount` tracked independently). **`CRITICAL`** notifies immediately (even on time-driven evaluations), and **`MISSED_CONFIRMED`** always notifies immediately.
3. **Per-Level Cooldowns & No Blanket `CRITICAL` Cooldown:** Same-level oscillation at `WATCH`/`AT_RISK` honors a `15`-minute `cooldownMinutes` gate; genuine higher-severity deterioration (including re-deterioration into `CRITICAL`) always bypasses ordinary cooldown.
4. **Max Two `CRITICAL` Reminders Per Active Episode:** Reminders become eligible at `+5` min and `+10` min anchored on `criticalDeliveredAt` (`maxCriticalRemindersPerEpisode = 2`). Intermediate step-downs (`CRITICAL -> AT_RISK/WATCH`) preserve `reminders` so used reminder keys (`REMINDER:ep_k:CRITICAL:1|2`) are never regenerated; counters reset only when the episode closes (`SAFE`) or a new episode opens.
5. **30-Minute `UNKNOWN_NOTICE` Flood Protection:** Emits at most once per uninterrupted `UNKNOWN` period (`unknownNoticeActive`) when `confirmedLevel >= WATCH` or `< 90` min to interchange, and enforces a dedicated `30`-minute `unknownCooldownMinutes` (`lastUnknownNotifiedAt`, retained across temporary fresh and `SAFE` recoveries). Dashboard risk displays `UNKNOWN` immediately even when repeat notices are suppressed.
6. **Acknowledgement (`SK=ACK`):** *"Got it"* suppresses equal/lower escalations and reminders within that episode, does **not** silence higher escalations (`CRITICAL`, `MISSED_CONFIRMED`) or first `UNKNOWN_NOTICE`, and never marks physical transfer complete.
7. **Recovery & Episodes:** Ordinary step-downs require two consecutive fresh evaluations. Clearing an estimated miss follows a separate path (`ESTIMATED_MISSED_CLEARED`). `RECOVERY` fires only on `SAFE` if a non-`UNKNOWN` alert was delivered on channel (`SENT`), closing the episode (`ep_1 -> ep_2`).
8. **Duplicate Protection:** Logical ticks derive `tick_<YYYY-MM-DDTHH:mm>` from scheduled time (checked against `TICK#` + `claimLease`), and notification outbox intents deduplicate atomically in `TransactWriteCommand`.
9. **`MISSED_ESTIMATED` vs. `MISSED_CONFIRMED`:** Observed B departure while A has fresh `predicted`/`derived` arrival `> B` emits `MISSED_ESTIMATED` (`ACTIVE` + `ESTIMATED_MISSED_CLEARED` if disproved); observed A arrival `> observed B` emits `MISSED_CONFIRMED` and closes monitoring.

---

## 7. System Architecture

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

---

## 8. AWS Service Mapping (Local proof and SAM template)

| AWS Component (`template.yaml`) | Responsibility | Current Execution Reality |
|---|---|---|
| **Amazon EventBridge Scheduler** | Triggers `MONITOR_TICK` (`rate(1 minute)`) with IAM role scoped to target SQS ARN | Executed on **LocalStack** (`aws:proof`, `test:localstack`); kept `DISABLED` by default |
| **Amazon SQS + DLQ** | Decouples ticks, enforces visibility timeouts, routes poison ticks after `maxReceiveCount=3` | Executed on **LocalStack** SQS (`pollSqsOnce` worker loop) |
| **AWS Lambda (`nodejs22.x`)** | `FogModeApiFunction` (`api.apiHandler`) & `FogModeMonitorTickFunction` (`monitorTick.monitorTickHandler`) | Bundled via `npm run build:lambdas` (`esbuild`); invoked in-process / via Node workers locally; `sam validate --lint` passes (**not** deployed to AWS Cloud) |
| **Amazon DynamoDB** | Single-table (`PK/SK`, `GSI1` for due journeys & sparse outbox, `ttl`), atomic transactions & budget reserve locks | Executed on **DynamoDB Local** (`127.0.0.1:8000`) |
| **Amazon API Gateway** | REST endpoints & CORS headers (`GET, POST, OPTIONS`) | Declared in `template.yaml`; served locally via Node HTTP (`127.0.0.1:3001`) or `sam local start-api` |

> Fog Mode has **not** been deployed to a live AWS cloud account. See [docs/aws-architecture.md](docs/aws-architecture.md) and [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md).

---

## 9. Technology Stack

- **Runtime & Language:** TypeScript (`5.7` root, `~5.9.3` frontend), Node.js `22.12+` in the 22.x series (`22.14.0` verified), Zod `4.6.7`.
- **AWS & Emulation:** `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-sqs`, `@aws-sdk/client-scheduler`, AWS SAM template (`template.yaml`), Docker Compose (`DynamoDB Local`, `LocalStack`).
- **Frontend:** React `19.2`, Vite `7.3.8`, Tailwind CSS `v4.1`, `lucide-react`.
- **Tooling & Testing:** Vitest `5.1.2`, Node built-in `node --test` (`tsx`), `esbuild` `0.25`.

---

## 10. Quick Start (Fastest Judge Demo — Zero Docker, Zero Keys, `SIMULATED`)

**Prerequisites:** Node.js `22.12+` in the 22.x series and npm (`v10.x`). Execute all commands from the **repository root** (`fog-mode/`). **Zero** Docker containers, AWS credentials, `.env` files, or API keys are required for the `dev:stack`, `#replay`, or `api:demo` demos below.

1. **Reproducible clean install (both dependency trees have committed lockfiles):**
   ```cmd
   npm ci
   npm --prefix frontend ci
   ```
2. **Terminal 1 — Start the integrated simulated backend + worker loop (`http://127.0.0.1:3001`, from repository root):**
   ```cmd
   npm run dev:stack -- --seed
   ```
3. **Terminal 2 — Start the frontend in Windows CMD (`http://127.0.0.1:5173`, from repository root):**
   ```cmd
   set VITE_API_URL=http://127.0.0.1:3001
   set VITE_DATA_MODE=SIMULATED
   set VITE_MONITORING=continuous
   set VITE_ALTERNATIVES=true
   npm --prefix frontend run dev
   ```
   *(Required Vite env vars for continuous mode: `VITE_API_URL`, `VITE_DATA_MODE`, `VITE_MONITORING`, and optional opt-in `VITE_ALTERNATIVES=true`. In PowerShell, assign with `$env:VITE_API_URL='http://127.0.0.1:3001'`, etc.)*
4. **Experience the demos:**
   - Open `http://127.0.0.1:5173/#setup`, keep the defaults (with destination `NDLS`), and click **Start monitoring** to watch `SAFE -> WATCH -> AT_RISK -> CRITICAL`, test **Got it** (`ACK`), **View alternative trains**, and **Stop monitoring**.
   - Open `http://127.0.0.1:5173/#replay` for pure client-side **Interactive Replay** (also runnable standalone with `npm --prefix frontend run dev` alone).
   - Stop monitoring and close both terminals first. In fresh terminals without the continuous-mode variables, for the fixed single-frame post-arrival demo (`http://127.0.0.1:3002`, no env vars needed via Vite `/api/` proxy), run `npm --prefix frontend run api:demo` alongside `npm --prefix frontend run dev`.
5. **Stop cleanly:** Click **Stop monitoring** in the UI (`POST /journeys/:id/stop`), then press `Ctrl+C` in both terminals.

---

## 11. Optional Isolated AWS Local Proof (Requires Docker, `SIMULATED`)

The local proof uses temporary resources and simulated data. It needs no live railway or Telegram credentials. Check the requirements of your LocalStack image before starting Docker.
- **Prerequisite:** Requires Docker Desktop running DynamoDB Local (`http://127.0.0.1:8000`) and LocalStack (`http://127.0.0.1:4566` with `sqs,scheduler`), e.g. `docker compose --profile aws-local up -d` (if ports `8000`/`4566` are free).
- **Run proof:**
  ```cmd
  npm run aws:proof
  npm run aws:proof -- --json
  ```
- Creates strictly isolated temporary resources (`FogMode_proof_<id>`, `fog-monitor-proof-*`), waits for emulated EventBridge Scheduler → SQS delivery, runs `pollSqsOnce` → `monitorTickHandler` → `DynamoDB` → `Outbox` → `DashboardSink` → in-process API auth (`401`/`401`/`200`) → controlled duplicate replay idempotency, then deletes and verifies absence of every temporary proof resource. See [docs/aws-architecture.md](docs/aws-architecture.md).

---

## 12. Testing & Verification

Latest verified suite results (re-verified through B6.6; `test:ddb` and `test:localstack` executed in B6.4 on `d56f02c`):

| Suite / Command | Verified Result | Environment / Notes |
|---|---|---|
| `npm run typecheck` & `npm run build:lambdas` | **PASS** | Root `tsc --noEmit` + `dist/lambdas/{api,monitorTick}.js` |
| `npm test` | **348 passed, 1 skipped** | Offline unit suite; `1` Windows `EPERM` symlink test skipped in `privateSamplePath.test.ts` |
| `npm run test:private` | **6 passed** | Gitignored private fixture normalisation, hero & alternatives checks |
| `npm run test:ddb` | **23 passed** | DynamoDB Local integration (`dynamoRepo.ddb.test.ts` + `outbox.ddb.test.ts`) |
| `npm run test:localstack` | **5 passed** | LocalStack + DDB integration (`localstack.e2e.test.ts` + `awsProof.localstack.test.ts`) |
| `npm --prefix frontend run typecheck` & `build` | **PASS** | Frontend TypeScript check & Vite bundle (`frontend/dist/`) |
| `npm --prefix frontend test` | **99 passed** (host Windows/Linux) | Runs all frontend & backtesting suites (`99` tests total; unprivileged sandboxed Windows shells fail `EPERM` on `historical.test.ts:118` symlink) |
| `npm run test:backtest` | **36 passed** (subset of `99` frontend tests) | Runs the `5` backtesting/historical/station suites (`frontend/tests/{backtest,policy-backtest,urgency,historical,stations}.test.ts`) via `node --import tsx --test` (counted inside the `99` frontend tests, not in addition to them) |
| `npm audit` & `npm --prefix frontend audit` | **0 vulnerabilities** | Verified on `d56f02c` |

*(Unique automated test arithmetic without double-counting: `348` backend + `6` private + `23` DynamoDB + `5` LocalStack + `99` frontend [including the `36` backtest cases from `npm run test:backtest`] = **`481` unique passed**, with **`1`** Windows backend symlink test skipped.)*

---

## 13. Comparative Evaluation Methodology

Fog Mode evaluates three strictly separated evidence streams documented in **[docs/evaluation-methodology.md](docs/evaluation-methodology.md)**:
1. **Synthetic Benchmarks (`SIMULATED`):** `40`-run benchmark (`8` scenarios × `5` profiles in [docs/backtesting.md](docs/backtesting.md) & [frontend/backtest/results.md](frontend/backtest/results.md)) plus a separate `50`-run timing study ([frontend/dev/backtest/urgency.md](frontend/dev/backtest/urgency.md)).
2. **Observed Historical Transfer Feasibility (`RECORDED`):** Offline manifest/timestamp ground-truth verification (`historical-cli.ts`).
3. **Assumption-Based Historical Reconstruction (`--reconstruct`):** Constant-delay sensitivity check without archived forecasts; private counts/records remain unpublished pending provider terms.

---

## 14. Reliability & Failure Handling

- **Concurrency & Idempotency:** Exclusive journey `leaseToken` fencing, deterministic `tick_<YYYY-MM-DDTHH:mm>` markers (`TICK#`), atomic DynamoDB `TransactWriteCommand` (`META` + `SK=ACK` `ackVersion` check + `RISK#` + `TICK#` + sparse `GSI1` `OUTBOX_PENDING` outbox), and outbox delivery claim tokens with bounded retry backoff (`15s`, `60s`, `300s`).
- **DLQ & Crash Recovery:** Failed SQS batches stay undeleted for retry and route to `fog-monitor-dlq` after `3` failed receives (`localstack.e2e.test.ts`).
- **Quota Fail-Closed Guards:** `BudgetRepo` protects `150` monthly reserve requests before any live HTTP attempt (`requireSynced: true`, `0` automatic retries on `401`/`403`/`429`/`3xx`), and `ProofRequestGuard` enforces cumulative `<= 40` campaign caps.

---

## 15. Known Limitations

Key limitations include unofficial crowdsourced RailRadar telemetry, strict `500`-request monthly API quota, heuristic transfer allowances and buffers, absence of seat/fare/PNR checks or runtime weather telemetry, local Docker/Node execution vs. cloud deployment, halt-gap assumptions in historical reconstruction, and unprivileged Windows symlink restrictions. See the full breakdown in **[docs/limitations.md](docs/limitations.md)**.

---

## 16. Repository Structure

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

---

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

---

## 18. Team Contributions (Team NeuralNexus)

- **Parth Madhav Singh:** Backend and AWS architecture (`template.yaml`, Lambda handlers, DynamoDB single-table persistence, transactional outbox), shared risk engine & alert policy (`shared/engine/**`), Telegram integration (`@FogModeAlertsBot`), data collection/validation & RailRadar budget/campaign guards, alternative-train backend, `npm run aws:proof` infrastructure proof, dependency security upgrades, and cross-branch integration.
- **Nilesh:** Passenger React UI (`Setup`, `Monitor`, `ActionWindow`, `AlternativesPanel`), interactive as-of `Replay` engine and scenarios, comparative synthetic backtesting & timing studies (`frontend/dev/backtest/**`), historical collector validator/CLI, responsive mobile UI, and frontend-backend API integration.
- **Both (Parth & Nilesh):** Cross-review across PRs, end-to-end integration testing, honesty & limitation reviews, and hackathon demonstration preparation.

---

## 19. AI-Assisted Development Disclosure

AI coding assistants (**Gemini via Antigravity**, **Claude**, and **ChatGPT**) were used during planning, implementation drafting, independent code review, and documentation verification. The risk and notification rules run in TypeScript without an LLM at runtime. See section 12 for recorded test results.

---

## 20. Data Sources & Attribution

- **RailRadar (`api.railradar.in`):** Independent crowdsourced Indian Railways telemetry provider used for optional live status and route lookups (private raw data excluded from git; publication terms unconfirmed).
- **Telegram Bot API:** Optional notification & interactive inline button delivery (`@FogModeAlertsBot`).
- **AWS Emulation & SDKs:** Official AWS SDK v3 for JavaScript, AWS SAM CLI, Amazon DynamoDB Local, and LocalStack Community.
- **Weather Attribution:** Open-Meteo historical endpoint access was tested during pre-event preparation; weather ingestion is not wired into the application runtime.
