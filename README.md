![Fog Mode — Two trains. One connection. AWS Winter Hacks 2026](docs/readme/fog-mode.png)

# Will I make my next train?

During winter fog, your train is 33 minutes late. What if your connecting train is late too?

**Fog Mode** checks both trains, allows for uncertainty and factors in the time you need to change platforms.

**Team NeuralNexus** · Simulated demo · AWS services tested locally

[Watch the demo (2:45)](https://youtu.be/8NbyDquJuCs) · [Try the replay](#try-the-replay) · [Architecture](#architecture) · [Local AWS proof](#local-aws-proof) · [Results](#results) · [Limitations](#limitations)

## One connection, two answers

**Patna Junction · 09:33 IST · Simulated replay**

You just arrived. With luggage, you need **25 minutes** to change trains.

| What you know at 09:33 | First train only | Fog Mode |
|:---|---:|---:|
| Connecting departure | 09:52 scheduled | 10:16 estimated |
| Time to change trains | 19 min | 43 min |
| Margin after a 25 min transfer | −6 min | +18 min |
| Risk | 🔴 **CRITICAL** | 🟡 **WATCH** |

The connecting train is now expected at 10:16. Fog Mode sets aside 8 of the 18 spare minutes because that estimate may change. **10 minutes remain**, just enough for WATCH. Check the platform and keep watching for updates.

### What happened next?

In the simulation, the train left at **10:06**. Everyone had the same 33-minute gap.

| Passenger | Time needed | Time to spare |
|:--|--:|--:|
| Standard | 15 min | +18 min |
| Luggage | 25 min | **+8 min** |
| Family | 30 min | +3 min |
| Senior | 35 min | **2 min short** |
| Extra mobility | 45 min | 12 min short |

The replay measures time between trains. It cannot confirm whether a passenger boarded.

## Try the replay

Run these commands from the repository root with **Node 22.14.0** and **npm 10**. The replay runs in your browser without Docker, API keys or a backend.

```sh
npm ci
npm --prefix frontend ci
npm --prefix frontend run dev
```

1. Open [Interactive Replay](http://127.0.0.1:5173/#replay). Choose **Featured · Patna Junction** and **Luggage**.
2. Move from **09:17** to **09:33**. Both trackers start at CRITICAL. Watch what changes when the second train's estimate arrives.
3. At the final step, switch to **Senior**. The same gap now leaves you two minutes short.

<details>
<summary>See the opening screen at 08:50 IST</summary>

![Simulated Patna replay comparing both trackers at 08:50](docs/readme/replay.png)

The replay follows SIM-A7 and SIM-B8 at PNBE. If Vite prints a different address, append `/#replay` to it.

</details>

## Reading the alerts

Fog Mode subtracts your transfer time and an uncertainty buffer from the gap between trains. The remaining minutes determine the risk level when both times are usable.

| Risk | Minutes left | What to do |
|:--|:--|:--|
| SAFE | 30 or more | Keep checking for changes. |
| WATCH | 10 to under 30 | Confirm the platform. |
| AT_RISK | 0 to under 10 | Ask staff about backup options. |
| CRITICAL | Below 0 | Check departure and alternatives now. |
| UNKNOWN | Unreliable timing | Check the station board or ask staff. |
| MISSED | Departure before arrival | Check whether the miss is confirmed. |

**Try a stale feed.** In the replay, choose **Stale feed**. After 16 minutes without fresh updates, Fog Mode shows UNKNOWN. A repeated reading cannot confirm a warning.

<details>
<summary>How timing, uncertainty and backup trains work</summary>

### Transfer time

Choose a preset above or enter 1–240 minutes. The [risk engine](shared/engine/evaluate.ts) uses IST (UTC+05:30) and keeps second-level precision.

### Uncertainty

Observed times add no buffer. Predicted times add 3 minutes and derived times add 8. A timetable alone cannot establish a reliable margin.

The horizon buffer adds 5% of the time until expected arrival, bounded between 0 and 10 minutes.

### Arrival and departure

Before arrival, an overdue departure estimate can trigger CRITICAL. After arrival, the [action window](frontend/src/ActionWindow.tsx) shows time left until departure separately from the original gap.

If departure is overdue and unconfirmed after arrival, a previously SAFE or WATCH gap becomes UNKNOWN. Missing, cancelled or stale data (over 15 minutes old) also prevents a SAFE assessment.

### Backup options

The [alternatives engine](shared/engine/alternatives.ts) ranks trains to the destination within 12 hours. Timetable-only options use a 15-minute buffer. Seat availability is unverified.

</details>

<details>
<summary>When a warning is sent, repeated or cleared</summary>

### Confirmation

WATCH and AT_RISK each need two consecutive fresh evaluations. At least one train's source timestamp must advance. A cached read cannot confirm a change.

CRITICAL and a confirmed miss trigger immediate alerts. A higher risk bypasses the ordinary 15-minute cooldown for repeated WATCH or AT_RISK warnings.

### Reminders and acknowledgement

A delivered CRITICAL alert can trigger up to two reminders, at 5 and 10 minutes. A temporary drop in risk does not reset that count.

**Got it** silences reminders and equal or lower warnings for the episode. Higher warnings and the first eligible UNKNOWN notice can still arrive. Acknowledgement never confirms boarding.

### Missing evidence

The dashboard shows UNKNOWN immediately. A notice is eligible if the confirmed risk is WATCH or higher, or the transfer is less than 90 minutes away.

The policy allows one notice per continuous UNKNOWN period with a 30-minute cooldown across brief recoveries. An observed departure with an unclear outcome gets at most one separate notice.

### Recovery

Two fresh lower readings confirm the higher risk of the pair. WATCH followed by SAFE still gives WATCH. Only two SAFE readings clear the episode.

After a delivered AT_RISK or CRITICAL warning, a confirmed improvement to WATCH can notify once per new actionable warning. The episode stays open. A drop from CRITICAL to AT_RISK stays silent.

The delivery worker checks the channel history again and discards outdated notices. SAFE recovery requires a prior delivered alert other than UNKNOWN on that channel.

### Estimated and confirmed misses

An observed departure before a fresh arrival estimate can trigger an estimated miss. Monitoring continues. Only fresh evidence can create or clear that estimate.

An observed arrival after an observed departure confirms a miss and ends monitoring. Equal timestamps give UNKNOWN.

[Alert policy](shared/engine/policy.ts) · [Delivery checks](backend/services/outboxService.ts) · [Algorithm notes](docs/algorithm.md)

</details>

## Architecture

**The AWS workflow was tested locally.** The team ran the handlers in Node.js with LocalStack and DynamoDB Local. There was no live AWS deployment or cloud billing for this proof.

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

### Where each part runs

| Component | Job | Test environment |
|:--|:--|:--|
| EventBridge Scheduler | Schedule a check | LocalStack |
| SQS and dead-letter queue | Queue checks and retries | LocalStack |
| Lambda handlers | Evaluate risk and serve requests | Node.js |
| DynamoDB | Save journeys and alerts | DynamoDB Local |
| API Gateway | Define HTTP routes | SAM template, local HTTP server |

<details>
<summary>Deployment settings, permissions and local ports</summary>

**Schedule.** The [SAM template](template.yaml) enables a one-minute schedule with permission to send to the target queue. Local tests use temporary schedules. Run `npm run scheduler:pause` to pause the persistent local schedule.

**Handlers.** The [API](backend/handlers/api.ts) and [monitor](backend/handlers/monitorTick.ts) target Node.js 22. The local queue poller calls the handler directly. SAM validation checks the template. LocalStack Community does not enforce the cloud IAM policies in this setup.

**Storage.** DynamoDB Local uses port 8000. A single table uses partition and sort keys, TTL and a secondary index for due journeys and pending notifications.

**HTTP.** Node serves the API on port 3001. The SAM local alternative uses port 3000. Protected operations use header tokens stored as SHA-256 hashes. See the [API contract](docs/api-contract.md).

**Delivery.** A separate worker handles dashboard notifications. Optional Telegram delivery uses the Bot API and a long-polling worker for commands.

[AWS design](docs/aws-architecture.md) · [Cost estimates](docs/aws-cost-estimate.md)

</details>

<details>
<summary>Technology stack and versions</summary>

| Layer | Tools |
|:--|:--|
| Interface | React 19.3.1, Vite 7.3.8, Tailwind 4.3.5, Lucide |
| Runtime | Node 22.12+ in the 22.x series, Zod 4.6.7 |
| TypeScript | 5.9.3 in both packages |
| Infrastructure | AWS SDK v3, SAM, Docker Compose |
| Testing and builds | Vitest 5.1.2, Node test runner, tsx, esbuild 0.25 |

</details>

## Local AWS proof

A scheduled check finds **20 minutes available** for a **25-minute transfer**. The dashboard receives a CRITICAL alert in this simulated run.

| Check | Observed in the local run |
|:--|:--|
| Dashboard | One alert delivered |
| Protected API | Missing or invalid token rejected, valid token accepted |
| Duplicate check | No extra history entries or alerts |
| Cleanup | All four temporary resources removed |

<details>
<summary>Run the proof with Docker</summary>

Install the root dependencies with `npm ci`. Check the requirements of your LocalStack image. The proof uses simulated trains 12367 and 20801 at PNBE. No RailRadar keys, Telegram credentials or .env file are needed.

**1. Start the services** if ports 8000 and 4566 are free. Skip this if DynamoDB Local and LocalStack with SQS and Scheduler are already running.

```sh
docker compose --profile aws-local up -d
```

**2. Run the proof.**

```sh
npm run aws:proof
```

For machine-readable output, use `npm run aws:proof -- --json` instead.

**3. Check the output.** Look for the scheduled event, database write, dashboard delivery and API responses (401, 401, 200). Confirm that duplicate processing adds no writes and cleanup succeeds.

</details>

## More ways to try Fog Mode

Use the installation commands under [Try the replay](#try-the-replay) once. These demos use simulated data without Docker or credentials. Stop Vite with **Ctrl+C** before switching modes because it reserves port 5173.

<details>
<summary>Watch a journey change from SAFE to CRITICAL</summary>

**Terminal 1 · Backend and monitoring**

```sh
npm run dev:stack -- --seed
```

**Terminal 2 · Choose one shell**

**Windows CMD**

```cmd
set VITE_API_URL=http://127.0.0.1:3001
set VITE_DATA_MODE=SIMULATED
set VITE_MONITORING=continuous
set VITE_ALTERNATIVES=true
npm --prefix frontend run dev
```

**PowerShell**
```powershell
$env:VITE_API_URL='http://127.0.0.1:3001'
$env:VITE_DATA_MODE='SIMULATED'
$env:VITE_MONITORING='continuous'
$env:VITE_ALTERNATIVES='true'
npm.cmd --prefix frontend run dev
```

Open [Setup](http://127.0.0.1:5173/#setup). Keep **99201 → 99202** at Patna Junction for New Delhi, with **Luggage** selected.

1. Click **Start monitoring**. Watch SAFE change to WATCH, AT_RISK and CRITICAL.
2. Select **Got it** and check the notification history.
3. Open **View alternative trains**, then **Stop monitoring**.

Stop both terminals with Ctrl+C.

</details>

<details>
<summary>Inspect a single post-arrival decision</summary>

Open two fresh terminals without the continuous demo's VITE variables. Vite forwards API requests to port 3002.

```cmd
:: Terminal 1
npm --prefix frontend run api:demo

:: Terminal 2
npm --prefix frontend run dev
```

Open [Setup](http://127.0.0.1:5173/#setup). Choose **Reset demo**, then **Check connection** to inspect the 16:59 IST frame.

</details>

## Results

Across **40 simulated runs** (8 scenarios × 5 profiles), waiting for confirmation reduced some unnecessary warnings. It also missed more transfers that proved infeasible.

| Measure | Immediate alerts | Confirmation policy |
|:--|--:|--:|
| Feasible transfers warned about | 13 of 19 | 11 of 19 |
| Warnings with at least 10 min to spare | 8 of 12 | 6 of 12 |
| Infeasible transfers missed | 2 of 16 | 4 of 16 |
| Decisions including unacknowledged reminders | 39 | 50 |

These results describe the simulated scenarios. Real-world accuracy remains unmeasured.

[Benchmark report](frontend/backtest/results.md) · [Evaluation method](docs/evaluation-methodology.md) · [Timing study](frontend/dev/backtest/urgency.md)

<details>
<summary>Reproduce the benchmark and understand its limits</summary>

```sh
npm run backtest
npm run test:backtest
```

This regenerates the [benchmark](docs/backtesting.md) outputs in `frontend/backtest/` and runs the five related suites.

- **Timing study.** The separate 50-run study looks at alert timing. Neither static study covers confirmed improvement to WATCH. Dedicated policy and outbox tests cover that case.
- **Recorded journeys.** The historical CLI checks observed timestamps separately. Private records and counts remain unpublished pending provider permission.
- **Reconstruction.** The `--reconstruct` option tests constant-delay assumptions when archived forecasts are unavailable.

</details>

## Verification

Run checks from the repository root. The backtest subset is already included in the frontend suite.

<details>
<summary>Unit tests, type checks and production builds</summary>

**Backend and shared engine**

```sh
npm run typecheck
npm test
npm run build:lambdas
```

**Frontend**

```sh
npm --prefix frontend run typecheck
npm --prefix frontend test
npm --prefix frontend run build
```

**Windows.** Without Developer Mode or suitable permissions, symbolic link tests may skip or fail with EPERM in `privateSamplePath.test.ts` and `historical.test.ts`.

</details>

<details>
<summary>Integration tests, template validation and dependency checks</summary>

| Command | Requirement |
|:--|:--|
| `npm run test:ddb` | DynamoDB Local on port 8000 |
| `npm run test:localstack` | DynamoDB Local and LocalStack on port 4566 |
| `npm run test:private` | Unpublished fixtures in backend/samples/private/ |

With the AWS SAM CLI installed, validate the template. Run npm audits in both packages.

```sh
sam validate --lint --region us-east-1
npm audit
npm --prefix frontend audit
```

</details>

<details>
<summary>Duplicate checks, failures and request limits</summary>

**Concurrent workers.** A journey lease and a marker derived from the scheduled minute protect against duplicate checks. A DynamoDB transaction checks the acknowledgement version and stores the risk, tick and pending alert together.

**Retries.** Delivery workers claim alerts and retry after 15, 60 and 300 seconds. Failed SQS messages move to the dead-letter queue after three failed receives.

**API budget.** Live requests require a synced budget with 150 monthly requests held in reserve. The proof campaign caps requests at 40. Redirects and responses 401, 403 and 429 receive no automatic retries.

</details>

## Limitations

- **Travel decisions.** Transfer times and buffers are estimates. Check station information before changing plans.
- **Cancellations.** A cancellation may appear on the dashboard without an immediate alert when the previous risk was SAFE and the transfer is still more than 90 minutes away.
- **Coverage.** The app does not check seats, fares, PNR or live weather. The optional RailRadar feed is crowdsourced and limited to 500 requests per month.
- **Testing.** Local emulation leaves cloud behaviour unverified. Historical reconstruction relies on assumptions about station stops.

[Read all known limitations](docs/limitations.md)

## Project guide

<details>
<summary>Find source files, design notes and runbooks</summary>

| Area | Start here |
|:--|:--|
| shared/ | [Risk rules and alert policy](docs/algorithm.md) |
| backend/ | [API contract](docs/api-contract.md) · [AWS design](docs/aws-architecture.md) |
| frontend/ | [UI guide](docs/frontend.md) · [Handoff](docs/frontend-handoff.md) · [Replay](docs/replay.md) |
| backtest/ | [Benchmark guide](docs/backtesting.md) · [Results](frontend/backtest/results.md) |
| scripts/ | [CLI reference](scripts/README.md) · [Live proof runbook](docs/live-proof-runbook.md) |
| Infrastructure | [SAM template](template.yaml) · [Docker services](docker-compose.yml) |
| docs/ | [Engineering notes](docs/engineering-notes.md) · [Team roadmap](docs/TEAM_ROADMAP.md) |

</details>

## Team NeuralNexus

**Parth Madhav Singh** built the backend, risk engine, alert policy and AWS workflow. He handled Telegram, data validation, request limits, alternative trains and dependency security.

**Nilesh** built the responsive passenger interface and replay. He handled frontend integration, comparative benchmarks, timing studies and historical data validation.

Both reviewed each other's work, tested the integrated system and prepared the demo.

### AI assistance

The team used Gemini via Antigravity, Claude, ChatGPT and OpenAI Codex for planning, code drafts, review and documentation. The risk and alert rules run in TypeScript without an LLM.

### Sources and tools

- **RailRadar** supplies optional train status and route data. Raw provider records stay private.
- **Telegram Bot API** supports optional alerts and controls through @FogModeAlertsBot.
- **AWS SDK for JavaScript v3** and the SAM CLI support the local setup with DynamoDB Local and LocalStack Community.
- **Open-Meteo** historical access was tested during preparation. Weather data does not drive the app.
