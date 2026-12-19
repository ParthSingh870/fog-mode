# Fog Mode frontend — submission runbook

Use PowerShell from the repository root, Node 22.17 and npm 10. No credentials,
Docker, railway requests or messaging services are needed. Use loopback only.
Use fresh shells when switching modes: Vite reads public configuration at startup.
Check for local Vite overrides before running a demo. Never put secrets in VITE_*.

## Clean install and modes

In a new checkout, install both dependency trees:

```powershell
npm.cmd ci
npm.cmd --prefix frontend ci
```

- **Offline Replay (SIMULATED):** run `npm.cmd --prefix frontend run dev` and open
  [Replay](http://127.0.0.1:5173/#replay). No API required.
- **Fixed check (SIMULATED):** run `npm.cmd --prefix frontend run api:demo` in
  another shell alongside the frontend dev command above. The default Vite proxy routes /api to port 3002. In Setup,
  select Reset demo, then Check connection. The date is intentionally fixed.
- **Continuous B1 (`SIMULATED`):** run `npm.cmd run dev:stack -- --seed` in Terminal 1 from the repository root (`http://127.0.0.1:3001`, integrated API + bounded 6-step `SIMULATED` worker, not `api:dev`). In a fresh Terminal 2 at the repository root:

```powershell
$env:VITE_API_URL='http://127.0.0.1:3001'
$env:VITE_DATA_MODE='SIMULATED'
$env:VITE_MONITORING='continuous'
$env:VITE_ALTERNATIVES='true'
npm.cmd --prefix frontend run dev
```

*(For live `LIVE` monitoring instead of `SIMULATED`, configure `RAILRADAR_API_KEY`, `FOGMODE_ENABLE_LIVE_RAILRADAR=true`, `FOGMODE_PROVIDER=live`, and the DynamoDB/LocalStack worker pipeline on the backend, and set `VITE_DATA_MODE='LIVE'` in a fresh shell—never fall back automatically to `SIMULATED`.)*

Open [Setup](http://127.0.0.1:5173/#setup). Use the default luggage example.
Stop your journey before leaving. Ctrl+C stops your development processes.
If a port is occupied, identify the owner first. Do not kill unrelated services.
The built static site needs its own API origin or reverse proxy; Vite's development
proxy does not ship with it.

## Passenger walkthrough

1. **Setup:** enter both train numbers, each service's origin date and the
   interchange code. Standard, Luggage, Family, Senior and Mobility allow
   15, 25, 30, 35 and 45 minutes respectively. Custom accepts 1–240 whole
   minutes. These are planning allowances, not measured station walking times.
   Use **Check connection** for fixed data or **Start monitoring** for B1.
2. **Monitor:** the evaluated risk describes the current assessment. The
   confirmed alert level can lag while the policy waits for fresh evidence.
   Risk history is not a delivery log. B1's default Luggage run progresses
   SAFE → WATCH → WATCH → AT_RISK → AT_RISK → CRITICAL, with three dashboard
   alerts. **Got it** targets an alert; it can suppress reminders but cannot
   make a connection safe. Choose **Stop monitoring** and confirm **Yes, stop
   monitoring**. Check the stopped status and retained histories before leaving.
3. **Action Window:** before arrival, estimated latest arrival is expected B
   departure minus the passenger allowance and the evaluator's buffer, once.
   Compare the raw and buffered margins. After arrival, distinguish the original
   gap from remaining time; walking progress is unknown. Stale or missing
   estimates are not a safe verdict. Confirm with station staff.
4. **Replay:** choose **The connecting train**, Luggage, and compare 16:35 and
   16:40 IST. Under **Try alert decisions**, repeat an update without refreshing
   its source timestamp, freeze the feed to age it, or acknowledge an eligible
   preview. Reset clears the experiment; rewinding discards later interactions.
   See the [Patna walkthrough](replay.md) and [benchmark interpretation](backtesting.md).

## Boundaries and limitations

React hash navigation retains the current journey and terminal status in memory.
The API adapter validates mode, identity, lifecycle and assessment data. Protected
operations use bearer headers; controls are lost on reload or close, which **does
not stop server monitoring**. Monitor polls sequentially (4 s B1, 60 s LIVE)
while visible; returning to a stopped journey reloads records, not risk polling.
Six B1 evaluations pause on a held simulation clock rather than exhausting synthetic runs (`STOPPED_BY_USER` or monitoring-window expiry closes the journey). Mock Telegram links (`mock: true`) do not open a real bot chat; real Telegram delivery requires backend bot credentials and `telegramWorker.ts`. Acknowledgment is never recovery or boarding.

On-demand **Alternatives** lookup is implemented for continuous monitoring (`VITE_ALTERNATIVES=true` against header-token-protected `GET /journeys/:id/alternatives`, returning `Cache-Control: private, no-store`): it requires `destinationStation` to be set at `POST /journeys`, returns at most `5` ranked options with explicit seat-availability disclaimers, is eligible only for `ACTIVE` journeys or `RESOLVED_MISSED_CONFIRMED` within `180` minutes of closure, enforces server-side `600s` route caching, `60s` per-journey cooldowns, and the `150`-request live budget reserve floor (`dev:stack` serves fake `PNBE -> NDLS` schedules; fixed `api:demo` and `#replay` keep alternatives disabled).

Replay uses the shared evaluator and policy on the visible observation prefix.
The Action Window uses evaluation time, not wall time. A planning estimate is
not a boarding deadline. The final Patna outcome is retrospective; feasibility
does not prove boarding. Seven interactive scenarios and eight benchmark cases
are different datasets. RECORDED is historical reconstruction, not live prediction.
LIVE requires a separately approved, provisioned API. No automatic mode fallback.
The public demo is SIMULATED throughout. Historical validation, actual Telegram
delivery evidence and final AWS execution footage are pending. B1 uses memory
and a local clock, not an AWS deployment. See the [API contract](api-contract.md)
and [B1 handoff](frontend-handoff.md); documented future routes are not proof
that a service is available.

## Human fresh-clone checklist (not a claim of execution)

- [ ] Start with a clean checkout and no private fixtures or inherited overrides.
      Record Node/npm versions, run both clean installs and check available ports.
- [ ] Run these public checks, without live or private test commands:

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend test
npm.cmd --prefix frontend run backtest
Get-FileHash frontend/backtest/results.*
npm.cmd run backtest
Get-FileHash frontend/backtest/results.*
npm.cmd --prefix frontend run build
npm.cmd audit
npm.cmd audit --omit=dev
npm.cmd --prefix frontend audit
```

- [ ] Compare both report hashes against the checkout and each other. Check
      40 simulated runs, 35 scored, five excluded; do not infer real accuracy.
- [ ] Exercise each mode separately. At 390 px and with keyboard only, check
      validation focus, profile selection, refresh, error recovery, acknowledgment,
      stop/cancel, retained records after navigation, then an independent journey.
- [ ] Check Replay rewind, duplicate, freeze, acknowledgment and reset. Verify
      that Patna's outcome disappears on rewind and stale data has no deadline.
- [ ] Verify no credentials in rendered output, URLs or logs. Do not share
      network captures containing authentication headers. Stop local processes.

## Backend handoff — Parth (M9)

Journey detail, risk and history are readable by journey ID without a bearer
token. They can disclose travel dates, routes, transfer needs and status if an
ID leaks. Before public deployment, require owner authorization or explicit,
revocable, redacted sharing; test missing/wrong-owner access, prevent caching
and redact identifiers in logs. Coordinate client headers with the contract.

Prior pre-upgrade registry advisories in development Vitest/Tinypool and runtime Zod were resolved by dependency upgrades recorded in commit `d7423d4` (`vitest` `5.1.2`, `vite` `7.3.8`, `zod` `4.6.7`), after which both `npm audit` and `npm --prefix frontend audit` recorded **0 vulnerabilities**. Continue bounding request payloads before schema validation and keep audit checks in the pre-release checklist.
