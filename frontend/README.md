# Fog Mode frontend

Check a two-train connection using the existing Fog Mode API and risk engine. The default demo is **SIMULATED**, not a tracking or notification service.

## Run locally (Windows PowerShell)

Tested with Node 22.17 and npm 10. The demo imports existing repository modules, so both root and frontend dependencies must be present. For a fresh checkout only, run `npm.cmd ci` and then `npm.cmd --prefix frontend ci` from the repository root. No credentials, Docker, AWS account or railway API calls are needed for the demo.

Terminal 1 — seeded API:

```powershell
Set-Location C:\Users\niles\fog-mode
npm.cmd --prefix frontend run api:demo
```

Terminal 2 — frontend:

```powershell
Set-Location C:\Users\niles\fog-mode
npm.cmd --prefix frontend run dev
```

Open [Fog Mode](http://127.0.0.1:5173/). Vite proxies `/api/` to the local demo on port 3002. Stop each terminal with Ctrl+C.

## Try the connection

1. Select **Reset demo** and **Check connection**. This checks 99201 → 99202 at PNBE on 17 December 2026, with the luggage profile.
2. The simulated clock is fixed at 16:59 IST. Arrival was observed at 16:50 and departure is predicted for 17:21. The original gap is 31 minutes, but only 22 minutes remain. Transfer progress is unknown.
3. Return to Setup and try a different profile or enter 1–240 whole minutes under Custom. Submitting creates a new journey and runs the same backend evaluation. Other train/date/station combinations may have incomplete data.

Setup validates numbers, origin dates and station codes. Monitor displays the assessment, suggested action, timing provenance, update ages and explanation.

## Continuous API mode (M5)

Port 3001 has an API but no integrated simulation worker in this checkout. In a separate terminal at the root, use `npm.cmd run api:dev` with the default in-memory demo configuration. In a **new** PowerShell window at the root:

```powershell
$env:VITE_API_URL='http://127.0.0.1:3001'
$env:VITE_DATA_MODE='SIMULATED'
$env:VITE_MONITORING='continuous'
npm.cmd --prefix frontend run dev
```

Use **Start monitoring**. An empty API should show uncertainty, not synthetic progress. Check history, refresh and confirm **Stop monitoring**. **Got it** requires an eligible alert. Creating a Telegram link is not proof that the bot is running. Do not open real links in offline tests. Mock links never launch Telegram. Reloading loses the in-memory controls; stop before closing. Use a fresh shell to return to the fixed demo.

LIVE uses continuous checks; RECORDED is a single retrospective assessment. Neither provisions data. Use HTTPS outside loopback and serve production over HTTPS.

## Interactive Replay (M3)

For Replay alone, only the frontend terminal is needed. Open [Replay](http://127.0.0.1:5173/#replay), keep **The connecting train** and **Luggage**, then press **Play**. Compare the scheduled departure with the latest estimate at each step. Use the slider or a previous timeline row to seek and pause. Changes to the transfer profile recalculate the visible history at the same clock time.

The six simulations use receipt and clock steps, not real-time intervals. At 1× each step lasts four seconds. The browser evaluates synthetic inputs locally; Replay does not fetch live data or simulate notification delivery.

## Configuration and checks

Defaults are shown in [.env.example](./.env.example). No environment file is required. Only use public values: `VITE_API_URL` selects the API base and `VITE_DATA_MODE` selects SIMULATED, RECORDED or LIVE. Restart Vite after changes. Changing the label does not provision data. Coordinate any live use with the backend owner first.

The stock API is separate: `npm.cmd run api:dev` at the repository root normally listens on port 3001. To use it, point the frontend at `http://127.0.0.1:3001` and select a supported mode. An empty in-memory API has no demo snapshots. A static production deployment needs an API URL or its own reverse proxy.

Manual checks from the repository root:

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend test
npm.cmd --prefix frontend run build
```

See [engineering notes](./engineering-notes.md) for integration boundaries and known limitations.
