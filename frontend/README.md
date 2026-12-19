# Fog Mode frontend

Check a two-train connection using the existing Fog Mode API and risk engine. The default demo is **SIMULATED**, not a tracking or notification service.

See the [submission runbook](../docs/frontend.md) for a clean-checkout checklist, security limitations and mode switching.

## Run locally (Windows PowerShell from repository root)

Tested with Node 22 and npm 10. All commands below must be executed from the **repository root** (`fog-mode/`), because the frontend imports shared repository modules and requires both root and frontend dependency trees. For a fresh checkout, run `npm.cmd ci` and then `npm.cmd --prefix frontend ci` from the repository root. No credentials, Docker, AWS account, or railway API calls are needed for the demo.

Terminal 1 — seeded fixed-frame API (run from repository root):

```powershell
npm.cmd --prefix frontend run api:demo
```

Terminal 2 — frontend dev server (run from repository root):

```powershell
npm.cmd --prefix frontend run dev
```

Open [Fog Mode](http://127.0.0.1:5173/). Vite proxies `/api/` to the local demo on port 3002. Stop each terminal with Ctrl+C.

## Try the connection

1. Select **Reset demo** and **Check connection**. This checks 99201 → 99202 at PNBE on 17 December 2026, with the luggage profile.
2. The simulated clock is fixed at 16:59 IST. Arrival was observed at 16:50 and departure is predicted for 17:21. The original gap is 31 minutes, but only 22 minutes remain. Transfer progress is unknown.
3. Return to Setup and try a different profile or enter 1–240 whole minutes under Custom. Submitting creates a new journey and runs the same backend evaluation. Other train/date/station combinations may have incomplete data.

Setup validates numbers, origin dates and station codes. Monitor displays the assessment, suggested action, timing provenance, update ages and explanation.

## Complete SIMULATED prototype (continuous monitoring and alternatives)

Use two PowerShell windows opened at the **repository root** (`fog-mode/`). Check whether ports 3001 and 5173 are already in use; do not stop an unknown service. No Docker, credentials, private data, seed or environment file required.

Terminal 1 — integrated B1 backend with its own simulation worker (run from repository root):

```powershell
npm.cmd run dev:stack
```

Terminal 2 — continuous frontend (run from repository root):

```powershell
$env:VITE_API_URL='http://127.0.0.1:3001'
$env:VITE_DATA_MODE='SIMULATED'
$env:VITE_MONITORING='continuous'
$env:VITE_ALTERNATIVES='true'
npm.cmd --prefix frontend run dev
```

Open [Setup](http://127.0.0.1:5173/#setup). Keep the current IST demo dates and Luggage, then select **Start monitoring**. Before the first worker tick the connection may be unknown. Over roughly 25 seconds, look for SAFE → WATCH → WATCH → AT_RISK → AT_RISK → CRITICAL in Risk history. The UI checks every four seconds after a completed batch; intermediate checks are read from backend history. Compare evaluated risk with confirmed alert level.

Expect three dashboard alerts (WATCH, AT_RISK, CRITICAL). Check the mock Telegram notice; no bot opens. Select **Got it** on CRITICAL. The six-check demo holds its last evaluation but remains ACTIVE. Acknowledgment does not establish safety. Confirm **Stop monitoring**, inspect both histories, and return to Setup for a new journey.

Reloading loses memory-only controls and does **not** stop the server journey. Stop before closing. Use Ctrl+C in both terminals and a fresh shell for the fixed demo on 3002. The API-only server is not the B1 worker; do not run both on 3001.

LIVE uses continuous checks; RECORDED is a single retrospective assessment. Neither provisions data. Use HTTPS outside loopback and serve production over HTTPS.

## On-demand alternative trains (M5C)

Use the two terminals above. The integrated stack serves the B2 route. Keep
`VITE_ALTERNATIVES` as an explicit opt-in for continuous monitoring: older or
restricted deployments may lack the provider. Off by default; it cannot enable
search in fixed mode or Replay. No endpoint discovery, automatic lookup or
fallback to a different data mode. Train numbers are strings of 3–10 digits
(0–9); outer spaces are trimmed and leading zeros retained.

Open [Setup](http://127.0.0.1:5173/#setup), reset the demo and check PNBE → NDLS.
Keep Luggage, start monitoring, then use **View alternative trains** below
the Action Window at AT_RISK or CRITICAL. The number and order depend on the
backend clock. At the final held check, inspect scheduled-only warnings,
destination arrival provenance and the seat disclaimer. **Refresh alternatives**
is a separate manual search. Stop monitoring and confirm that the panel disappears.
Use a fresh shell for fixed mode. Replay and fixed checks never call this route.

- The optional destination is sent only at journey creation. To add it later,
  stop the active journey and create another. The simulated route is PNBE → NDLS only.
- The read-only GET journey alternatives endpoint uses the in-memory bearer
  header. It is never part of polling. Active searches are offered at AT_RISK,
  CRITICAL and MISSED. An estimated miss is not a confirmed outcome. Only
  `RESOLVED_MISSED_CONFIRMED` allows a terminal lookup; the server checks the
  180-minute window. Legacy missed, stopped, made and unknown-outcome closures
  do not qualify. A search neither resumes monitoring nor confirms a miss.
- Ranking and transfer tiers come from B2. A scheduled departure is not a
  running confirmation. The response's retrieval time is not railway freshness.
  Live route caching (600 s) and per-journey cooldown (60 s) are server rules,
  not a promise of fresh data. The UI also throttles live searches, invalidates
  outdated results and never retries automatically. Unsearched dates and budget
  protection do not mean that no trains exist.
- [Response validation](src/alternatives.ts) uses the shared alternatives contract
  and checks identity, data mode, route, times and ranking before display.
  Historical fixtures and the collector stay outside the app.
- B4 reference only: the server prefers immutable `closedAt` over legacy
  `lastCheckedAt` / `updatedAt`. No client clock or acknowledgment changes the
  search window. The reference maps campaign denials to generic `BUDGET_PROTECTED`;
  specific guidance requires a matching structured reason, never raw error text.
  This is not global request pacing. After merge, recheck expiry after ACK and
  denial mapping using simulated providers before any live demonstration.

## Interactive Replay (M3)

For Replay alone, only the frontend terminal is needed. Open [Replay](http://127.0.0.1:5173/#replay), keep **The connecting train** and **Luggage**, then press **Play**. Compare the scheduled departure with the latest estimate at each step. Use the slider or a previous timeline row to seek and pause. Changes to the transfer profile recalculate the visible history at the same clock time.

The six original simulations and the featured journey use receipt and clock steps, not real-time intervals. At 1× each step lasts four seconds. Replay assumes immediate dashboard receipt for policy feedback, but never contacts a provider or sends messages.

## Featured Patna Junction journey (M7A)

Choose **Try the featured Patna Junction journey**, keep Luggage and play. This is a fictional SIMULATED interchange, not a published railway record. Compare the two trackers at 09:17 and 09:33 IST. The connecting train's delay changes the estimate; the timetable alone does not. The final step switches to the observed outcome instead of issuing another warning. Try Senior or set Custom to 33 minutes. Use the back button on the card to return to the last assessment.

Duplicate update preserves the source timestamps. Stale feed skips new receipts and moves forward 16 minutes where the decision window allows it. Reset restores the original journey. Got it applies to the selected alert after its decision; it does not resolve the risk.

## Offline benchmark and historical inputs

From the repository root run `npm.cmd run backtest --prefix frontend` or `npm.cmd run backtest`. Both regenerate [Markdown](./backtest/results.md) and [JSON](./backtest/results.json) for the original eight synthetic cases using the same [frontend runner](./dev/backtest/run.ts). The root command delegates through a [wrapper](../backtest/run.ts).

Read the [benchmark guide](../docs/backtesting.md) for the cutoffs, excluded runs and the trade-off between immediate warnings and confirmed notification decisions. The featured Patna journey is not part of the scored benchmark.

See [Replay methodology](../docs/replay.md) for the station fixture contract, as-of rules, outcome scoring and permissions.

## Configuration and checks

Defaults are shown in [.env.example](./.env.example). No environment file is required. Only use public values: `VITE_API_URL` selects the API base and `VITE_DATA_MODE` selects SIMULATED, RECORDED or LIVE. Restart Vite after changes. Changing the label does not provision data. Coordinate any live use with the backend owner first.

The stock API is separate: `npm.cmd run api:dev` at the repository root normally listens on port 3001. To use it, point the frontend at `http://127.0.0.1:3001` and select a supported mode. An empty in-memory API has no demo snapshots. A static production deployment needs an API URL or its own reverse proxy.

Manual checks from the repository root (`fog-mode/`):

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend test
npm.cmd --prefix frontend run build
```

See [engineering notes](./engineering-notes.md) for integration boundaries and known limitations.
