# M1 engineering notes

## Request path

- [App](./src/main.tsx) manages hash navigation, form state and the current public journey summary in memory. [Setup](./src/Setup.tsx) uses shared profile minutes. [Validation](./src/journey.ts) preserves leading zeros, checks calendar dates and sends explicit minutes only for Custom. The UI restricts train numbers to digits and station codes to alphanumerics; the backend string schema is more permissive.
- [API client](./src/api.ts) calls POST `/journeys`, then GET `/journeys/:id/risk`. Backend service types are type-only imports. The browser does not import the server runtime or calculate risk. It checks journey identity, source and response consistency, uses a 10-second timeout, and does not retry creation automatically or switch data modes on failure.
- [Monitor](./src/Monitor.tsx) maps the returned level to text and an icon, not to a new severity or alert decision. It uses remaining departure time after arrival, otherwise the connection gap. Departure does not prove whether the passenger boarded. Age is measured at evaluation, not at page view.
- Only LIVE schedules another risk read after 60 seconds on success, except for MISSED. Hiding the tab cancels the live read and timer; returning triggers a fresh read. Leaving Monitor cancels outstanding work. Failed checks offer manual retry. These reads do not schedule railway acquisition.

## Why a local harness?

The stock API reads snapshots, not a provider. Separate in-memory processes cannot share them. The [demo setup](./dev/demo.ts) loads the third existing scenario frame through ScenarioProvider and injects the same simulated clock into cache operations and the real API handler. The [loopback transport](./dev/server.ts) serves it without private samples, live providers or a worker. Restarting clears journeys. Fixed time is intentional: advancing wall time would invalidate this demonstration.

The [offline tests](./tests/frontend.test.ts) substitute HTTP transport for in-process handler calls and test error paths separately. Expected levels in assertions are regression checks, not responses supplied to passengers.

## Integration limits and risks

- **Start monitoring** is a single assessment in the demo. It does not start a worker, advance time or send alerts. A journey created successfully is not evidence of worker health. The stock API can report a missing worker even when HTTP requests succeed.
- Reload loses the selected journey. Leaving the page does not stop a backend journey. A cancelled POST may already have succeeded. The one-time token and Telegram link arrive in the HTTP response but are not saved by the app. Do not share network captures. Coordinate token lifecycle, stop and acknowledgement before enabling persistent monitoring.
- Only health, creation and risk routes were implemented at M0. Journey retrieval, search, alternatives, history, replay and notification controls are not integrated. Advice to check backups is not an in-app train recommendation. RECORDED refers to reconstruction, not historical live predictions. LIVE and RECORDED were not verified end to end.
- The simulated setup hint describes the bundled fixed scenario, not arbitrary external simulation servers. Do not use this local harness as a public service. Keep credentials and private railway files out of browser assets and Vite variables.
- M1 owns only frontend files. Coordinate changes to service types, scenario exports, data contracts or replay module ownership with the backend developer.
