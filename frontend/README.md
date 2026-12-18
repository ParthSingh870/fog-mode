# Fog Mode frontend — M1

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

1. Select **Reset demo** and **Start monitoring**. This checks 99201 → 99202 at PNBE on 17 December 2026, with the luggage profile.
2. The simulated clock is fixed at 17:05 IST. Arrival was observed at 16:50 and departure is predicted for 17:21. The original gap is 31 minutes, but only 16 minutes remain. Transfer progress is unknown.
3. Return to Setup and try a different profile or enter 1–240 whole minutes under Custom. Submitting creates a new journey and runs the same backend evaluation. Other train/date/station combinations may have incomplete data.

Setup validates numbers, origin dates and station codes. Monitor displays the assessment, suggested action, timing provenance, update ages and explanation. Replay is a pending page without playback controls.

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
