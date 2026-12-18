# FOG MODE: Two-Person Team Roadmap (v2)
AWS Winter Hacks 2026 | Team NeuralNexus | Parth Singh (Track B: backend/AWS) + Nilesh Kumar (Track F: frontend/replay/backtest)
Written 18 Dec 2026. Hard deadline Sun 20 Dec midnight IST. **Internal submit deadline: Sun 9 PM.**

**Location:** commit this file as `docs/TEAM_ROADMAP.md`. It replaces `FOG_MODE_TEAM_ROADMAP.md` and contains no secrets.

The original single-person roadmap `docs/ROADMAP.md` is gitignored, so it will **not** be in Nilesh's clone. This file is self-sufficient for Track F: it contains the replay method, the backtest method, the UI spec and the honesty rules. Parth may also send the original privately; Nilesh can keep it in his local `docs/` (it stays gitignored). Where the two disagree on WHO does something, this file wins. Where they disagree on HOW something is built (honesty rules, algorithms, labels), the original wins.

**Honesty rules (everyone, always):** never invent accuracy, latency, cost or impact numbers; label every data surface LIVE, RECORDED or SIMULATED; missing or stale data is never SAFE; historical replay is an as-of reconstruction, not recorded live predictions; no raw RailRadar data in the repo; no secrets anywhere.

---

## 0. The one principle

Work **in parallel on different folders** and meet only at **contracts**. Anything one person needs from the other is a named **handoff** with a time (Section 6). If you are blocked, do not wait: mock it, write the request down, keep going.

---

## 1. Who owns what

| Area | Owner |
|---|---|
| Risk engine, alert policy, polling, messages (`shared/engine/**`) | Parth |
| Shared domain types (`shared/types.ts`) | Parth (Nilesh may propose additive changes via PR) |
| Backend APIs, services, repositories, workers, DynamoDB, SQS, EventBridge, SAM | Parth |
| Telegram integration and notification delivery | Parth |
| Alternatives backend (Phase 5), optional weather | Parth |
| RailRadar key, API budget, fixture collection, live runs | Parth |
| AWS proof for the video, cost estimate, template tests | Parth |
| Frontend (all pages and components) | Nilesh |
| Replay engine (pure TypeScript, as-of reconstruction) | Nilesh |
| Backtest code and report | Nilesh (runs on real data with Parth, see 8.3) |
| Synthetic public twin and public scenarios | Nilesh |
| Frontend-backend integration | Nilesh |
| README, writeup, limitations | Both (Parth coordinates, final read by both) |
| Final testing, fresh-clone test, video, submission | Both |

---

## 2. Folder ownership (prevents merge conflicts)

**Parth only:** `backend/**`, `shared/engine/**`, `shared/types.ts`, `template.yaml`, `scripts/**`, `docker-compose.yml`, root `package.json` and lockfile, root Vitest config and test scripts, `.env.example`, `docs/api-contract.md`, `docs/algorithm.md`, `docs/architecture.md`, `docs/engineering-notes.md`.

**Nilesh only:** `frontend/**` (its **own** `package.json` and lockfile, not the root one), `shared/replay/**` (new), `fixtures/public/**` (new), `backtest/**` (new), `docs/replay.md`, `docs/backtesting.md`, `docs/frontend.md`, `docs/engineering-notes-frontend.md`.

**Shared files (small PRs, other person reviews):** `README.md`, `docs/limitations.md`, `docs/writeup.md`.

Rules:
1. Never edit a file in the other person's area. Need a change? Write it in `docs/requests/for-backend.md` or `docs/requests/for-frontend.md` (one bullet: what, why, how urgent) and carry on with a mock.
2. `shared/types.ts` changes are **additive only** (add fields or types, never rename or remove). Parth reviews.
3. Frontend dependencies go in `frontend/package.json`. Never touch the root lockfile.
4. Each person appends to their **own** engineering-notes file. We merge them into the writeup at the end.
5. Nilesh does not edit root config. The root Vitest config discovers `shared/**/*.test.ts`, `backend/**/*.test.ts` and (added by Parth in B1) `backtest/**/*.test.ts`; root scripts `backtest` and `test:backtest` are added by Parth and point at `backtest/run.ts`, which Nilesh creates. Frontend tests run from `frontend/` with its own scripts.

---

## 3. Contracts (the only things both sides rely on)

1. **Types:** `shared/types.ts`. Frontend and replay import from it. Replay also imports the **pure** functions `evaluate()` and `decide()` from `shared/engine`. Parth keeps `shared/engine` and `shared/types.ts` free of Node-only and AWS imports (add a test that checks this). If a Vite build of the frontend fails because of an import, Parth fixes it.
2. **HTTP API:** `docs/api-contract.md`. Dev base URL `http://127.0.0.1:3001` (api:dev), SAM local `http://127.0.0.1:3000`.
3. **Labels:** every data surface shows `LIVE`, `RECORDED` or `SIMULATED` with data age. The UI never mixes them.
4. **Auth:** a journey has a secret token returned once by `POST /journeys`. The frontend keeps it in memory or `localStorage`, sends it in a header, and **never puts it in a URL**.

### API status for the frontend (confirm against `docs/api-contract.md`, then Parth fixes gaps in task B1)
| Endpoint | Status |
|---|---|
| `GET /health` | built |
| `POST /journeys` | built |
| `GET /journeys/:id/risk` | built |
| `POST /journeys/:id/acknowledge` (token) | built |
| `POST /journeys/:id/stop` (token) | built |
| `GET /journeys/:id/notifications` (token) | built |
| `POST /journeys/:id/telegram/link` (token) | built and tested. Response fields: `journeyId`, `telegramDeepLink`, `expiresAt`, `expiresInSeconds`. **Keep `telegramDeepLink`**; a `deepLink` alias may only be added, never replace it. An explicit `mock:true` mode for credential-free dev is pending (B1) |
| `GET /journeys/:id` (summary: both trains, labels, ages, lifecycle) | documented in `docs/api-contract.md`, **not implemented** (B1) |
| `GET /journeys/:id/history` (risk transitions with reasons) | documented, **not implemented** (B1) |
| `GET /journeys/:id/alternatives` (token) | Phase 5 (B2) |
| CORS | dev API: built (preflight, `Authorization`, `X-Journey-Token`). SAM `template.yaml`: pending (B1) |

---

## 4. Git workflow (humans only, agents never run git)

- Branches: `backend` (Parth), `frontend` (Nilesh), `main` = integration. Each person commits only to their own branch.
- Every person uses their **own** `git config user.name/email`, so GitHub history shows both contributors. Do **not** squash-merge; use "merge commit" or "rebase and merge" so commits stay visible.
- **Sync rhythm (every 3 to 4 hours and before each milestone):**
  1. Finish a chunk, run its tests, commit on your branch, push.
  2. `git fetch origin` then `git merge origin/main` into your branch, fix conflicts, rerun tests, push.
  3. Open a PR to `main`. The other person reads the file list (not the whole diff), runs it, approves. Merge.
- Never commit: `.env`, `backend/samples/private/**`, real tokens or keys, `node_modules`, `dist`.
- Parth runs the secret-pattern history scan before every push to `main`.
- Repo history must match the event dates. No backdating. No huge single commit at the end.

---

## 5. Schedule and milestones (IST)

| When | Parth (Track B) | Nilesh (Track F) | Milestone |
|---|---|---|---|
| **Fri 18 Dec, now to 4 PM** | **B1 first (about 1.5 h)**: unblock frontend (dev stack, CORS, missing endpoints). Then B2 (Phase 5, 3 h max). | F0 setup (1 h), then F1 replay engine and synthetic twin (3 h), no backend needed | **M0 4 PM:** `npm run dev:stack` works on Nilesh's machine |
| Fri 4 PM to midnight | B2 finish, ZIP review (one round), push | F2 Replay page: hero journey, Naive vs Fog Mode, profile switcher, reliability buttons | **M1:** Replay hero works in the browser with the synthetic twin |
| **Sat 19 Dec morning** | B3 collect fixtures (about 40 requests) and export real hero for local video use | F3 Setup, Monitor, Got it, Stop against `dev:stack` | **M2:** Setup to Monitor to Got it to Stop, simulated data |
| Sat afternoon | B4 live proof run (real trains to Telegram), B5 hardening starts | F4 Alternatives, notifications, Telegram connect UI. F5 backtest code on synthetic fixtures | **M3:** backtest runs on real fixtures, `docs/backtesting.md` exists |
| Sat evening | B5 finish, ZIP review, README backend and AWS parts | F6 polish, frontend tests, screenshots. **Fresh-clone test on Nilesh's machine** | **M4:** fresh clone works from README only |
| **Sun 20 Dec** | 9 to 12: bug fixes only. **12 noon: feature freeze.** 12 to 4: record AWS and Telegram clips. | 9 to 12: bug fixes only. 12 to 4: record UI and Replay, edit video | **M5:** video done by 4 PM |
| Sun 4 to 9 PM | Writeup, links check in signed-out browser, **submit by 9 PM** | Same, second pair of eyes | Submitted |

If you fall behind, use the cut list in Section 11. Never cut the Replay page, the engine and policy, the AWS segment, tests, docs, or the video.

---

## 6. Handoffs (what moves between you, and when)

| # | What | From to | By | How the receiver verifies |
|---|---|---|---|---|
| H1 | Repo access, `.env.example`, Node 22 installed, Nilesh clones and runs `npm install`, `npm test` (public suite) | Parth to Nilesh | Fri now | 187 public tests pass on Nilesh's machine |
| H2 | `npm run dev:stack` plus `docs/frontend-handoff.md` (URLs, flow, curl examples in CMD), CORS, missing endpoints | Parth to Nilesh | Fri 4 PM | Nilesh creates a journey and watches it change level |
| H3 | Phase 5 alternatives API (token-protected) | Parth to Nilesh | Fri night | Nilesh calls it from the UI |
| H4 | Synthetic twin and scenario files plus `shared/replay` API | Nilesh to Parth | Fri night | Parth runs `npm test` and loads the twin |
| H5 | Real fixtures exist on Parth's machine, `npm run backtest` ready | Nilesh (code) and Parth (data) | Sat noon | Parth runs the backtest and commits `docs/backtesting.md` |
| H6 | Real hero export for local video use (not committed) | Parth to Nilesh via a local, gitignored file | Sat | Replay shows "RECORDED (local)" on Parth's machine only |
| H7 | Live proof clips (LIVE trains to Telegram) | Parth | Sat or Sun | Clips saved and named |
| H8 | Fresh-clone test report | Nilesh to Parth | Sat evening | Written list of every snag |

**Secrets and data rules for two machines**
- Only Parth holds the RailRadar key, Telegram bot token and private samples. Nilesh never needs them.
- Raw RailRadar JSON is never committed and never sent over chat. Backtest results (counts) may be committed.
- Anything that needs real data (backtest on real files, real hero, live run, real Telegram) runs on **Parth's machine**, in a short screen-share if needed.
- RailRadar's terms forbid sharing the API key and nothing in them allows combining several accounts' quotas. So: **no key sharing and no second account.** All real API requests stay on Parth's key and machine.

---

## 7. Track B: Parth (backend), task list

- **B1 Unblock the frontend (do first, about 1.5 h).** Compose existing parts; do not rebuild. Build the two missing endpoints (`GET /journeys/:id`, `GET /journeys/:id/history`). Extend the existing `POST /journeys/:id/telegram/link` for credential-free dev (`mock:true`) and keep `telegramDeepLink` unchanged. Keep the existing dev CORS, verify a browser preflight, add SAM CORS. Build `npm run dev:stack` from the existing InMemoryRepo, ScenarioProvider, MonitorService and DashboardSink (one shared in-memory state, automatic scenario loop, `--seed`). Add a browser-boundary test for `shared/**`. Add Vitest discovery for `backtest/**/*.test.ts` and root scripts `backtest` and `test:backtest` (pointing at `backtest/run.ts`, which Nilesh creates). Write `docs/frontend-handoff.md` and update `docs/api-contract.md`.
- **B2 Phase 5.** Alternatives service (RailRadar `GET /v1/trains/between/{from}/{to}?date=...&live=true`, one request per refresh, cached, budget-checked), token-protected endpoint, Telegram Alternatives button. Weather last and optional. Prompt already given.
- **B3 Fixtures.** Collect about 40 requests of completed journeys for 12367 and 20801 (private files). Export the real hero for local video use. Run `npm run backtest` once Nilesh's code is merged and commit the generated report.
- **B4 Live proof.** One real monitored pair during an evening window with a request cap (for example 40 requests), real Telegram alert path, clips saved. Keep at least 150 requests protected.
- **B5 Hardening.** Failure tests (mocked), template assertion tests, `npm run aws:proof` (narrated one-pass log for the video), cost estimate with current AWS prices and date, limitations, remove or clearly label the unused Telegram poller Lambda helper, README backend and AWS parts.
- **B6 Freeze and submit.** Secret scan of working tree and history, final counts, writeup, links check.
- **B7 (optional stretch) Real AWS proof.** Only per Section 9A, 2 hours max, no money, no mandate.

---

## 8. Track F: Nilesh (frontend, replay, backtest)

### 8.1 Replay engine (`shared/replay`, pure TypeScript, runs in the browser)
- Input: two normalised `TrainSnapshot`s (train A, train B), interchange, required transfer.
- **As-of reconstruction, no look-ahead.** Build an event stream from observed station timestamps of both trains. At event time `t`, A's known delay is its delay at the latest observed station with timestamp <= t. Derive the ETA at the interchange (tier `derived`). Same for B's departure.
- Each frame calls `evaluate()` then `decide()` exactly like the live worker, with `sourceUpdatedAt = t` so each frame counts as a fresh update.
- Also compute the **Naive** result per frame by reusing `evaluateNaiveAOnly()` from `shared/engine` (train A's delay against B's scheduled departure, same required transfer, no buffer). Do not reimplement it.
- **Decision frames stop at A's observed arrival.** After that, add one separate **retrospective outcome** frame computed from the observed gap (hero: 40 min 55 s gives WATCH, AT_RISK, CRITICAL for 25, 35, 45 min). Do not mix post-arrival live logic into the hero numbers.
- Test: changing any observation after `t` must not change frames at or before `t`.
- Interactive controls (client-side, no backend): transfer profile switch (15, 25, 35, 45, custom), **duplicate tick** (same fresh key, nothing changes), **stale feed** (freeze `sourceUpdatedAt` until UNKNOWN), **Got it** (ack suppresses repeats but a higher level still alerts). These are the "reliability demonstrations".
- Every frame shows the label (`RECORDED`, `SIMULATED`) and the text: "Reconstructed from observed timestamps. Not recorded live predictions."

### 8.2 Public synthetic twin and scenarios (`fixtures/public`)
- Twin labelled **"SIMULATED (modelled on a real 10 Dec 2026 journey)"**: A scheduled 16:48, observed 17:27:48; B scheduled 17:30, observed 18:08:43; delays grow realistically across 8 to 12 events; predicted departures are **never earlier than scheduled**.
- Extra scenarios: both trains late, MISSED_CONFIRMED, MISSED_ESTIMATED later corrected, stale feed to UNKNOWN.
- No raw RailRadar data in the repo. The real recorded hero only loads from a gitignored local file on Parth's machine.

### 8.3 Backtest (`backtest/`, command `npm run backtest`)
- Reads normalised fixtures. Two loaders: synthetic (tests, public) and raw private RailRadar JSON via Parth's `backend/services/normaliser` (real run, on Parth's machine).
- For required transfer 15, 25, 35, 45 and each (A, B, date) pair. Ground truth = final observed gap minus required.
- Policies: **Naive**, **Margin-only without hysteresis**, **Fog Mode (evaluate + decide)**.
- Metrics (counts, no marketing percentages): pairs evaluated; first-alert time and lead time before A's arrival; needless alerts (alerted but final margin >= 10 min); missed warnings; notifications per journey; share of UNKNOWN; requests per monitored journey.
- Tune thresholds only on the earlier dates and report on the later dates. Print N. If infeasible cases are few or zero, say so. Output `docs/backtesting.md` (generated). Note: Open-Meteo showed no dense-fog window (minimum visibility about 3,620 m), so this is a **delay** backtest, not a fog backtest.

### 8.4 Frontend (`frontend/`, Vite + React + TypeScript + Tailwind)
Pages: **Setup**, **Monitor** (with alternatives, notification history, Got it, Stop), **Replay** (the hero). Hash navigation is enough, mobile first at 390 px.
Components: `RiskBadge` (colour, icon and text), `DataChip` (label, age, provenance), `MarginBar`, `StateTimeline`, `AlertPreview` (what Telegram would say, from `shared/engine/messages`), `AlternativesList`, `WeatherChip` (only if Parth ships weather).
Design: calm departure-board feel, high contrast, tabular monospace for times, one accent per risk level, big tap targets, plain language, never colour-only, English and Hinglish toggle if time remains. No map. No generic purple-gradient look.
Setup page: train numbers and dates, interchange station (typed code with validation, no autocomplete API calls), transfer profile or custom minutes, "Connect Telegram" (uses the link endpoint), "Try Replay Demo" (no login, no key, no backend).
Monitor page: polls `GET /journeys/:id/risk` and history every 5 to 10 s, shows both trains, available vs required vs buffer, reason in plain words, data label and age, notifications, Got it and Stop. Handles loading, errors, UNKNOWN and terminal states honestly.

### 8.5 Frontend tests and docs
A few Vitest tests (formatting, label logic, replay determinism). `npm run build` and typecheck clean. Screenshots at 390 px and desktop for the README. `docs/frontend.md` and `docs/replay.md`.

---

## 9A. The AWS requirement (checked against the official pages on 18 Dec)

What the official Winter Hacks pages say:
- Rules: "Your project has to use AWS, and your demo video has to show it. Naming AWS in the writeup alone is not enough."
- The brief ("Build with AWS"): use AWS open-source tools on your own machine, AWS cloud services, or a mix. The open-source list ("Runs locally, no AWS account needed") includes **SAM CLI and LocalStack**, alongside Strands Agents, Finch, Cedar and others.
- Judging: "Projects built locally and projects deployed on AWS are scored with the same care." Using an AWS open-source project or AWS services is mandatory to win a prize.
- Judges see only the video.

**Conclusion:** our SAM + LocalStack + DynamoDB Local setup meets the stated requirement. Real AWS is not required and earns no extra points by the rules. What matters is that the video **shows** AWS doing real work: `template.yaml`, the EventBridge Scheduler tick, the SQS message, the handler, the DynamoDB conditional write rejecting a duplicate, tests passing, and one clear sentence on where AWS fits. The writeup lists each service and says plainly that it ran locally and was checked with `sam validate --lint`.

**Optional real AWS proof (stretch; 2 hours max; only if milestone M3 is on time; never on the critical path):**
- Goal: one short clip of the same SAM stack answering `GET /health` from a real AWS endpoint. Nothing more.
- Billing safety: use only a **new** account on the AWS **Free plan** ("no charges incurred unless you upgrade to a Paid plan"; limited to select services; lasts up to 6 months or until credits run out). The Free plan and credits are for new AWS customers only, so the existing recovered account may be put on a Paid plan: do **not** use it. **Never approve a UPI AutoPay mandate or enter payment details you are not comfortable with.** AWS's own pages differ on whether a payment method is asked at sign-up, so stop if sign-up demands one.
- Other no-account options: the free 8-hour sandboxes on AWS Builder Center (what they allow is not verified; check first) and the organisers' credit-request form.
- Keep the safe defaults in `template.yaml` (demo profile, simulated provider, live RailRadar off, `AllowAwsCloud` false). A real deploy uses simulated data only, never holds a RailRadar key or Telegram token, and is deleted after recording.
- If any step needs money, a mandate, or more than 2 hours: stop and keep the local proof.

---

## 9. Video and submission split

| Part | Who |
|---|---|
| Script lock (Saturday night, using Section 17 of the original roadmap) | Both |
| Screen recordings: Setup, Replay hero, profile switching, reliability buttons, backtest table | Nilesh |
| AWS segment (`template.yaml`, `aws:proof`, scheduler to SQS to handler to DynamoDB, duplicate rejected), tests green, Telegram on a phone, LIVE clip | Parth |
| Editing and captions | Nilesh |
| Upload to YouTube, writeup, links in a signed-out browser, submit | Parth submits, Nilesh checks |

Rules: under 3:00. AWS visibly shown. Labels visible. No keys, tokens, `.env`, chat ids or authorization headers on screen. List all AI tools used by **both** (Antigravity and the model shown in it, Claude, ChatGPT).

**Eligibility (both, today). These are two different things:**
1. *General participation and prizes:* every member registers with their own WeMakeDevs account and qualifies on their own (a captain cannot register the team). Student verification on AWS Builder Center is mandatory, and the rules allow doing it before or after submitting.
2. *Amazon fast-track interview:* only pre-final (2028) and final (2027) year students. Eligibility is checked against the registration details and the Builder Center profile, and both must be correct and the student status verified **before the hackathon you enter**. Prizes and interviews are separate decisions, and nothing is guaranteed.

Nilesh confirms today: registered, checked in, verified (and on what date), graduation year, profile details. If he verified after 17 Dec 8 AM, email contact@wemakedevs.org to ask how that affects fast-track eligibility; do not assume. Parth completed verification before the hackathon and is in the 2028 batch.

---

## 10. Daily sync ritual (15 minutes, three times a day)

Morning, afternoon, night. Each person says: done, doing next, blocked. Then check the handoff table, merge to `main` if a milestone is ready, run `npm test` and the frontend build on `main`, and update the shared checklist.

---

## 11. Risks and cut list

| Risk | Mitigation |
|---|---|
| Frontend blocked on backend | B1 first. Replay needs no backend. Mock with `docs/requests`. |
| Merge conflicts | Folder ownership, own package.json for frontend, own notes files, merge `main` every 3 to 4 hours. |
| `shared/**` not browser-safe | Test and fix in B1. |
| Real data needed only on one machine | Real-data steps run on Parth's machine. Aggregate results get committed. |
| Time overrun | One review round per phase. Cut in this order: Hinglish toggle polish, weather chip, optional demo control endpoints, static replay deploy, extra scenarios. |
| Demo recording fails | Record clips Saturday evening as a backup. Replay works offline. |
| Eligibility problem for a teammate | Check today (Section 9). |
| Doubt that local AWS counts | Section 9A: the official pages list SAM CLI and LocalStack and score local and deployed projects equally. Show AWS clearly in the video. Real AWS is an optional stretch only. |
| Fresh clone breaks | Nilesh tests on his machine Saturday evening, Parth fixes. |

Never cut: engine and policy, Replay page, the AWS segment, tests, docs, video.

---

## 12. Antigravity prompts

Give each person's Antigravity the standing rules in the header first. The agent must never run git, must ask before installs, Docker actions and deletes, must not use secrets, and must not make live API calls.

### Parth: P-B1 (do first)
```
Same standing rules as before (no git, ask before installs/Docker/deletes, no secrets, no live API calls, no real Telegram, preserve all 210 tests, Hinglish explanations, log failures in docs/engineering-notes.md). Phases 0 to 4 are pushed. Do not refactor earlier phases or rewrite the risk engine or alert policy unless a test exposes a real bug. Time-box: about 1.5 hours.

Goal: unblock Nilesh (frontend, branch "frontend") who must work without Docker, keys, private samples or Telegram. COMPOSE EXISTING PARTS; do not build a parallel implementation.

Already built and tested (do not rebuild): GET /health, POST /journeys, GET /journeys/:id/risk, POST /journeys/:id/acknowledge, POST /journeys/:id/stop, GET /journeys/:id/notifications, POST /journeys/:id/telegram/link (token-protected, uses createTelegramBindingLink), dev API CORS in backend/handlers/api.ts (OPTIONS, Authorization, X-Journey-Token), npm run api:dev, api:dev:ddb, demo:monitor, InMemoryRepo, ScenarioProvider, SimulatedProvider, RecordedProvider, SnapshotCoordinator, MonitorService, DashboardSink, the transactional outbox, evaluate(), evaluateNaiveAOnly(), decide().

Tasks:
1. Implement the two endpoints that docs/api-contract.md documents but the handler and template.yaml lack: GET /journeys/:id (summary: both trains' key times, data labels and ages, lifecycle state, current level, no tokens or chat ids) and GET /journeys/:id/history (risk transitions with level, margin, buffer, reasons, label, time). Add both to template.yaml.
2. Telegram link: keep the existing response fields journeyId, telegramDeepLink, expiresAt, expiresInSeconds unchanged (a deepLink alias may only be ADDED). Add an explicit mock mode for credential-free dev: when no bot configuration exists in a dev profile, return the same shape plus mock:true and a placeholder link, and never create or consume a real binding. Do not touch the existing binding logic.
3. CORS: keep the dev CORS. Add a test or script that proves an OPTIONS preflight with Authorization and X-Journey-Token headers from http://localhost:5173 succeeds. Add equivalent CORS configuration to template.yaml and run sam validate --lint.
4. npm run dev:stack: one process composing API on 127.0.0.1:3001 + a shared InMemoryRepo + ScenarioProvider (SIMULATED) + the MonitorService loop advancing the scenario every few seconds + DashboardSink outbox delivery, all sharing the SAME in-memory state so the API reflects loop updates. Support --seed to create a demo journey and print its id and token (dev only; refuse in a prod profile). Must work with no Docker, no API keys, no private samples, no Telegram, no external network. Keep LIVE, RECORDED and SIMULATED strictly separate (SIMULATED only here).
5. Browser boundary: add an automated test that fails if any shared/** production file imports a Node built-in, the AWS SDK or backend/**. Also prove it by bundling shared/engine and shared/types for the browser (for example esbuild --platform=browser) and report the result. A real Vite build will be run by Nilesh in F1.
6. Test discovery: add backtest/**/*.test.ts to the root Vitest include, and add root scripts "backtest" (tsx backtest/run.ts) and "test:backtest" that print a clear message if backtest/ does not exist yet. Do NOT create any backtest/**, frontend/** or shared/replay/** files; those belong to Nilesh.
7. Write docs/frontend-handoff.md: base URLs (dev 3001, SAM 3000), the Setup to Monitor to Got it to Stop flow, the token rule (header only, never in a URL), CMD curl examples, what LIVE/RECORDED/SIMULATED mean, and the mock Telegram link behaviour. Update docs/api-contract.md with example JSON for every endpoint above.
8. Tests for the new endpoints, mock link, preflight, dev:stack wiring and the browser boundary. Preserve all 210 existing tests.
Acceptance: with no Docker, a client runs dev:stack --seed, creates or reads a journey, watches the level change within about a minute, reads summary and history, acknowledges and stops. Report counts per suite (typecheck, test, test:private, test:ddb, test:localstack), files changed, suggested commit message, blockers. STOP and wait for "next". Do not start Phase 5.
```

### Parth: next prompts
After B1, run the **Phase 5 prompt** (already given). Later: B3 (fixtures; "Phase 6" prompt from before, but replay and backtest code now belong to Nilesh, so Parth only needs the collector, the real-hero local export and running the backtest), then B5 hardening (Phase 8 prompt, backend parts only).

### Nilesh: header (paste once at the start of every new Antigravity chat)
```
You are the frontend, replay and backtest engineer for Fog Mode (AWS Winter Hacks 2026, team NeuralNexus). Read docs/TEAM_ROADMAP.md (all sections), docs/api-contract.md and docs/frontend-handoff.md. If the original docs/ROADMAP.md is not on this machine, do not ask for it: docs/TEAM_ROADMAP.md already contains the replay method, the backtest method, the UI spec and the honesty rules.

Rules:
- Never run any git command. I commit manually on branch "frontend".
- Ask before: installing packages, deleting files, any Docker action.
- You may edit ONLY: frontend/**, shared/replay/**, fixtures/public/**, backtest/**, docs/replay.md, docs/backtesting.md, docs/frontend.md, docs/engineering-notes-frontend.md. Never edit backend/**, shared/engine/**, shared/types.ts, template.yaml, scripts/**, root package.json. If you need a change there, add a bullet to docs/requests/for-backend.md and continue with a mock.
- frontend/ has its own package.json and lockfile. Never touch the root lockfile.
- No secrets, no RailRadar key, no Telegram token, no live API calls. Never put a journey token in a URL.
- Never invent numbers. Label every data surface LIVE / RECORDED / SIMULATED. Missing or stale data is never SAFE.
- Log failures and fixes with times in docs/engineering-notes-frontend.md. Explain important decisions to me in simple Hinglish (2 to 4 lines).
- Workflow: plan, implement, run checks, then give me: summary, test and build results, suggested commit message, blockers. STOP and wait for "next".
```

### Nilesh: F1 (scaffold + replay engine + synthetic twin)
```
Task F1. Plan first, then implement.
1. Scaffold frontend/ with Vite, React, TypeScript and Tailwind (own package.json). Add an alias so frontend can import from ../shared. Prove it: import evaluate and decide from shared/engine and types from shared/types in a tiny page and make npm run build pass. If a Node-only import breaks the browser build, do not edit shared/**; add it to docs/requests/for-backend.md.
2. Implement shared/replay (pure TypeScript, no I/O): buildTimeline(trainA, trainB, interchange, requiredMinutes) following docs/TEAM_ROADMAP.md Section 8.1: as-of reconstruction with NO look-ahead, each frame calls evaluate() then decide() with sourceUpdatedAt = t, a Naive result per frame by REUSING evaluateNaiveAOnly() from shared/engine (do not reimplement it), decision frames stop at A's observed arrival, plus one separate retrospective outcome frame from the observed gap. Support injected events: duplicate tick, stale feed, Got it (ack), transfer profile change.
3. fixtures/public: a synthetic twin labelled "SIMULATED (modelled on a real 10 Dec 2026 journey)" (A scheduled 16:48, observed 17:27:48; B scheduled 17:30, observed 18:08:43; 8 to 12 realistic events; predicted departures never earlier than scheduled) and scenarios: both trains late, MISSED_CONFIRMED, MISSED_ESTIMATED later corrected, stale feed to UNKNOWN. No raw RailRadar data.
4. Tests (Vitest, 25+): no look-ahead (changing a future observation does not change earlier frames), the twin gives WATCH/AT_RISK/CRITICAL for 25/35/45 min in the retrospective frame while the Naive result is CRITICAL, duplicate tick changes nothing, stale feed becomes UNKNOWN, ack suppresses a repeat but a higher level still alerts, labels always present.
Acceptance: tests pass, build passes, docs/replay.md explains the method and its honesty limits. Report counts, files changed, suggested commit message, blockers. STOP and wait for "next".
```

### Nilesh: later prompts (same format, in this order)
- **F2 Replay page:** scenario picker, play/pause/scrub, "as-of 17:05" clock, Naive vs Fog Mode side by side, profile switcher, reliability buttons, AlertPreview using `shared/engine/messages`, label and honesty caption always visible.
- **F3 Setup and Monitor against `dev:stack`:** create journey, poll risk and history, both trains, margin bar, reasons, notifications, Got it, Stop, error and UNKNOWN states.
- **F4 Alternatives, notification history, Telegram connect UI** (after B2 and B1).
- **F5 Backtest** per Section 8.3, first on synthetic fixtures with tests; Parth runs it on real files.
- **F6 Polish and tests:** responsive checks at 390 px and desktop with screenshots, small Vitest suite, README demo section, `docs/frontend.md`, fresh-clone test notes.

---

## 13. Definition of done (Sunday noon freeze)

- [ ] Replay hero works offline in the browser and is clearly labelled.
- [ ] Setup to Monitor to Got it to Stop works against the dev stack and, once on Parth's machine, with real Telegram.
- [ ] Alerts and policy behave as in the original roadmap, shown in the video.
- [ ] AWS segment recorded: template, scheduler to SQS to handler to DynamoDB, duplicate rejected, tests green.
- [ ] `docs/backtesting.md` generated from real fixtures (or states honestly what is missing).
- [ ] README with suite-wise test counts (187 offline public, 17 DynamoDB Local, 4 LocalStack, 2 private), architecture diagram, limits, AI-tool disclosure for both people.
- [ ] Fresh-clone test passed on a second machine.
- [ ] History scan for secrets clean. No raw RailRadar data in the repo.
- [ ] Video under 3:00, links tested signed out, submitted by 9 PM.
