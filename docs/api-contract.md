# Fog Mode API Contract

Base URL (local dev): `http://127.0.0.1:3001` (`npm run dev:stack` or `npm run api:dev`) or `http://127.0.0.1:3000` (`sam local start-api`). *(The separate fixed-frame frontend demo server `npm --prefix frontend run api:demo` listens on `http://127.0.0.1:3002`.)*
All backend API handlers share identical Zod schemas, CORS headers (`GET,POST,OPTIONS`, `Content-Type`, `Authorization`, `X-Journey-Token`), and JSON envelopes.

## Common Conventions

- **Timestamps:** ISO-8601 strings with explicit timezone offset (primarily `+05:30` IST).
- **Input sanitisation:** All string inputs (`trainANumber`, `trainBNumber`, dates, station codes) are trimmed before validation (prevents whitespace bugs such as trailing `%09` tabs). Train numbers require 3–10 digits (`/^\d{3,10}$/`).
- **Data honesty:** Every train/risk/alternative/replay payload includes `label` (`LIVE | RECORDED | SIMULATED`), `provenance` (`observed | predicted | derived | scheduled`), and timestamp/age fields.
- **Auth on protected routes:** `POST /journeys` returns a one-time `token`. Protected routes require `Authorization: Bearer <token>` or `X-Journey-Token: <token>` (query-string `?token=` returns `401`). The backend stores only `tokenHash` (SHA-256).
- **Error envelope & HTTP error codes (`backend/handlers/api.ts`):**
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Human-readable explanation"
    }
  }
  ```
  - `400 INVALID_JSON` — malformed JSON request body
  - `400 VALIDATION_ERROR` — Zod schema validation failure
  - `400 INVALID_ACTION` — domain validation error (e.g., invalid `?limit=`, unknown ACK episode/key, inactive Telegram link request)
  - `401 UNAUTHORIZED` — missing or invalid bearer / `X-Journey-Token` header on a token-protected route
  - `404 NOT_FOUND` — unknown `journeyId`
  - `404 ROUTE_NOT_FOUND` — unmatched HTTP method/path (including deferred routes below)
  - `500 INTERNAL_ERROR` — unexpected server error

---

## Authorization model

- **Unauthenticated creation (`POST /journeys`):** Documented separately from read endpoints — any caller who can reach the API can create a new journey without prior credentials, receiving a newly minted `journeyId` and a one-time secret `token` (stored server-side only as SHA-256 `tokenHash`). Journey creation never calls RailRadar or consumes RailRadar API budget.
- **Identifiers vs. secrets:** `journeyId` (`"jrn_"` + 12 hex chars from `randomUUID()`, ~48 random bits) appears in URLs, client state, and Telegram callback data (`ack:` / `alt:`), so it is an identifier, not a secret.
- **Header-only auth & CORS:** Protected endpoints require `Authorization: Bearer <token>` or `X-Journey-Token: <token>` (query-string `?token=` is rejected with `401`). CORS sets `Access-Control-Allow-Origin: *`; authentication is strictly header-only with no cookies.
- **Allowlisted read DTOs & zero upstream reads:** `GET /journeys/:id`, `GET /journeys/:id/risk`, and `GET /journeys/:id/history` read stored state/snapshots only (plus optional non-`prod` local `RECORDED` fallback when explicitly enabled) and never call RailRadar or consume budget.

Read endpoints are accessible to anyone who knows the journey ID; they expose itinerary and risk state but no credentials, chat identifiers or message text. Token-protected endpoints cover every mutation, notifications and alternatives.

| Endpoint | Auth | What it exposes |
|---|---|---|
| `POST /journeys` | None (unauthenticated creation) | Mints `journeyId`, one-time secret `token`, 15m single-use `telegramDeepLink` (or dev mock link), and public `journey` summary; zero RailRadar calls or budget use. |
| `GET /health` | None | Profile, storage mode, watchdog status, optional queue depth, and API budget counters. |
| `GET /journeys/:id` | None (`journeyId` only) | Allowlisted `PublicJourneyDetailResult`: itinerary, `telegramLinked` boolean, lifecycle summary, `currentRisk`, and `trainASummary`/`trainBSummary` from stored snapshots. Excludes tokens, `tokenHash`, `telegramChatId`, `telegramMessageId`, binding codes, lease/claim tokens, `ack`, and `messageText`. |
| `GET /journeys/:id/risk` | None (`journeyId` only) | `RiskEvaluation`, `TemplatedExplanation` (`en`/`hinglish`), and optional `retrospectiveNote` from stored snapshots only (no RailRadar calls or budget use). |
| `GET /journeys/:id/history` | None (`journeyId` only) | Allowlisted chronological `history` and `notifications` decision summaries (`episode`, `level`, `alertKind`, `channel`, `status`, timestamps, `suppressedReason`). Excludes tokens, `tokenHash`, `telegramChatId`, `telegramMessageId`, `claimToken`, `tickId`, `lastError`, `ack`, and `messageText`. |
| `GET /journeys/:id/alternatives` | Journey token (header-only) | Strictly read-only (`Cache-Control: private, no-store`). Ranked feasible backup trains, search `basis`, `counts`, and `seatDisclaimer` (`SIMULATED`/`RECORDED`/`LIVE` when enabled and budget-guarded). |
| `POST /journeys/:id/acknowledge` | Journey token (header-only) | Records passenger acknowledgement in `SK=ACK` and returns updated `ack` state. |
| `POST /journeys/:id/stop` | Journey token (header-only) | Idempotently transitions an `ACTIVE` journey to `STOPPED_BY_USER` and returns updated status. |
| `GET /journeys/:id/notifications` | Journey token (header-only) | Paginated redacted outbox notifications (including `messageText`), `ack` state, and `dashboardNotifications`; strips `claimToken`, `tokenHash`, `telegramChatId`, `telegramMessageId`, and `lastError`. |
| `POST /journeys/:id/telegram/link` | Journey token (header-only) | Generates a fresh 15-minute single-use Telegram binding deep link (or dev mock link) for an `ACTIVE` journey. |

---

## Endpoints

### 1. `POST /journeys`
Create a monitored two-train connection journey.

**Request body:**
```json
{
  "trainANumber": "12367",
  "trainADate": "2026-12-10",
  "trainBNumber": "20801",
  "trainBDate": "2026-12-10",
  "interchangeStation": "PNBE",
  "destinationStation": "NDLS",
  "profilePreset": "luggage",
  "requiredTransferMinutes": 25,
  "language": "en"
}
```
Notes:
- `requiredTransferMinutes`: integer `1..240`. If `profilePreset` is not `"custom"`, defaults to the preset value (`normal=15`, `luggage=25`, `family=30`, `senior=35`, `extra_mobility=45`).
- `language`: `"en" | "hinglish"` (default `"en"`).

**Response (`201 Created`):**
```json
{
  "journeyId": "jrn_01...",
  "token": "raw_secret_token_shown_once",
  "telegramDeepLink": "https://t.me/FogModeAlertsBot?start=<15m_single_use_binding_code>",
  "telegramLinkExpiresAt": "2026-12-17T11:45:00.000Z",
  "journey": {
    "telegramLinked": false
  }
}
```
> `telegramDeepLink` uses a cryptographically random, single-use binding code (`sha256` stored only, 15-minute expiry) and **never** includes the secret journey `token`.

---

### 2. `GET /journeys/:id`
Return explicit allowlisted public journey summary: journey details (including optional `lastCheckedAt` for the latest monitoring check attempt, separate from `currentRisk.evaluation.evaluatedAt`), lifecycle state, `currentRisk` (`evaluation` + `explanation`), and both train summaries at the interchange (`label`, `sourceUpdatedAt`, `ageMinutes`, safe `interchangeCall`). Never exposes `token`, `tokenHash`, `telegramChatId`, binding codes, claim/lease tokens, internal errors, internal `assessmentDisposition` flags, or private ACK/notification message payloads. *(Runtime weather ingestion and UI weather chips are deferred / not implemented.)*

- **Authoritative evidence & read-time projection:** When `journey.lastRisk` exists, both `GET /journeys/:id` and `GET /journeys/:id/risk` project from `journey.lastRisk` at read time (`projectAuthoritativeRisk`): preserving the accepted `evaluatedAt` and `sourceUpdatedAtA/B` (without fabricating timestamps or mixing rejected/TTL-expired cache snapshots), exposing `projectedAt` alongside original `assessmentAgeMinutesA`/`assessmentAgeMinutesB` vs current `ageMinutesA`/`ageMinutesB` (`null`/`undefined` on missing/invalid timestamps, never `0`), recomputing live departure-dependent countdowns, prediction expiry, and B7R-01 unconfirmed-departure status via `evaluate()`, and failing closed to `UNKNOWN` (`stale: true`, `STALE_DATA` / `MISSING_SOURCE_FRESHNESS` / `FUTURE_SOURCE_TIMESTAMP`) once non-`RECORDED` evidence ages past `15` minutes (`> 15`). `RECORDED` historical journeys never become wall-clock stale.

**Illustrative response excerpt (`200 OK`)** — simulated values and example wording. Times use IST. Minute values are rounded for display only.
```json
{
  "journey": {
    "journeyId": "jrn_01...",
    "trainANumber": "12367",
    "trainADate": "2026-12-10",
    "trainBNumber": "20801",
    "trainBDate": "2026-12-10",
    "interchangeStation": "PNBE",
    "requiredTransferMinutes": 25,
    "profilePreset": "luggage",
    "language": "en",
    "dataMode": "SIMULATED",
    "status": "ACTIVE",
    "telegramLinked": false,
    "nextCheckAt": "2026-12-10T17:34:48+05:30",
    "createdAt": "2026-12-10T11:15:00+05:30",
    "updatedAt": "2026-12-10T17:29:48+05:30"
  },
  "lifecycle": {
    "status": "ACTIVE",
    "confirmedLevel": "WATCH",
    "episodeId": "ep_1",
    "episodeActive": true,
    "remindersSentCount": 0
  },
  "currentRisk": {
    "evaluation": {
      "level": "WATCH",
      "dataLabel": "SIMULATED",
      "evaluatedAt": "2026-12-10T17:29:48+05:30",
      "stale": false
    },
    "explanation": {
      "en": "...",
      "hinglish": "..."
    }
  },
  "trainASummary": {
    "trainNumber": "12367",
    "startDate": "2026-12-10",
    "label": "SIMULATED",
    "sourceUpdatedAt": "2026-12-10T17:27:48+05:30",
    "ageMinutes": 2,
    "interchangeCall": {
      "stationCode": "PNBE",
      "scheduledArrival": "2026-12-10T16:48:00+05:30",
      "arrival": { "at": "2026-12-10T17:27:48+05:30", "provenance": "observed" }
    }
  },
  "trainBSummary": {
    "trainNumber": "20801",
    "startDate": "2026-12-10",
    "label": "SIMULATED",
    "sourceUpdatedAt": "2026-12-10T17:28:48+05:30",
    "ageMinutes": 1,
    "interchangeCall": {
      "stationCode": "PNBE",
      "scheduledDeparture": "2026-12-10T17:30:00+05:30",
      "departure": { "at": "2026-12-10T18:08:43+05:30", "provenance": "predicted" }
    }
  }
}
```

---

### 3. `GET /journeys/:id/risk`
Return latest authoritative `RiskEvaluation`, naive Train-A-only comparison, and templated explanation (`en` and `hinglish`), using the same read-time freshness projection as `GET /journeys/:id` once a worker evaluation exists (unless blocked earlier by `DATA_MODE_MISMATCH`), while keeping `RECORDED` retrospective evaluation non-stale.

**Illustrative response excerpt (`200 OK`)** — simulated values and example wording. Times use IST. Minute values are rounded for display only.
```json
{
  "journeyId": "jrn_01...",
  "evaluation": {
    "level": "WATCH",
    "availableMinutes": 40.92,
    "marginMinutes": 15.92,
    "totalBufferMinutes": 3,
    "pessimisticMarginMinutes": 12.92,
    "naiveAvailableMinutes": 2.2,
    "naiveLevel": "CRITICAL",
    "reasons": ["BOTH_TRAINS_DELAYED", "WATCH_BUFFER_TIGHT"],
    "dataLabel": "SIMULATED",
    "evaluatedAt": "2026-12-10T17:29:48+05:30",
    "stale": false
  },
  "explanation": {
    "en": "12367 arrived at PNBE. The original gap is 40 min 55 s. Estimated time until departure is 38 min 55 s. Transfer progress is unknown.",
    "hinglish": "12367 PNBE pahunch gayi hai. Original gap 40 min 55 s tha. Departure tak lagbhag 38 min 55 s bache hain. Transfer progress pata nahi hai."
  }
}
```

---

### 4. `GET /journeys/:id/history`
Return chronological (`oldest -> newest`) public accepted risk transitions (`history`) and allowlisted notification decision summaries (`notifications`).
- **Query parameters (`?limit=`, `?cursor=`):** optional `limit` integer clamped to `1..100` (default: `50`) and optional `cursor` for reverse-chronological continuation. Bounded queries (`listAcceptedByJourneyPage`) filter out `assessmentDisposition === 'REJECTED'` and legacy pre-B7.6 rejection reasons (`CACHED_READ_NO_CLEARANCE`, `CACHED_READ_NO_ESTIMATED_MISS`), while preserving legitimate silent/pending entries and retaining rejected rows internally in `RISK#` for auditability. Returns the latest `limit` accepted entries ordered chronologically (`oldest -> newest`) plus `historyHasMore` (`boolean`) and optional `historyNextCursor` (`string`) when additional bounded pages remain; `notifications` are similarly capped at up to `100` entries.
- **Alert kinds in summaries & outbox:** includes `ESCALATION`, `REMINDER`, `UNKNOWN_NOTICE`, `ESTIMATED_MISSED_CLEARED`, and `RECOVERY` (`level: "SAFE"` closes the episode; `level: "WATCH"` represents a confirmed B7.2 improvement alert from `AT_RISK`/`CRITICAL` that keeps `episodeActive: true`).
- **Privacy allowlist:** Excludes protected notification `messageText`, `ack` metadata, tokens, `telegramChatId`, `telegramMessageId`, `claimToken`, and internal delivery error details (full notification records remain on token-protected `GET /journeys/:id/notifications`).

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "status": "ACTIVE",
  "dataMode": "SIMULATED",
  "history": [
    {
      "evaluatedAt": "2026-12-18T12:15:00+05:30",
      "level": "WATCH",
      "missedCertainty": null,
      "transferState": "BEFORE_ARRIVAL",
      "connectionGapMinutes": 47,
      "availableMinutes": 47,
      "timeUntilDepartureMinutes": 100,
      "marginMinutes": 22,
      "totalBufferMinutes": 8.65,
      "pessimisticMarginMinutes": 13.35,
      "reasons": ["BOTH_TRAINS_DELAYED", "WATCH_BUFFER_TIGHT"],
      "dataLabel": "SIMULATED",
      "stale": false,
      "decisionReason": "WATCH_TWO_FRESH_CONFIRMATIONS",
      "alertDecision": "INTENT_TRIGGERED",
      "notificationIntentStatus": "PERSISTED_CLAIMED",
      "notified": false
    }
  ],
  "notifications": [
    {
      "episode": "ep_1",
      "level": "WATCH",
      "alertKind": "ESCALATION",
      "missedCertainty": null,
      "reminderNumber": null,
      "channel": "DASHBOARD",
      "status": "SENT",
      "createdAt": "2026-12-18T12:15:00+05:30",
      "sentAt": "2026-12-18T06:45:01.000Z",
      "suppressedReason": null
    }
  ]
}
```

---

### 5. `GET /journeys/:id/alternatives` (Token-Protected, Strictly Read-Only)
Return validated, ranked, explainable alternative trains departing `interchangeStation` toward `destinationStation`.
- **Auth, Cache & Safety:** Requires `Authorization: Bearer <token>` or `X-Journey-Token: <token>` header (query-string `?token=` returns `401 UNAUTHORIZED`; unknown journey returns `404 NOT_FOUND`). Returns `Cache-Control: private, no-store`. Strictly read-only: never writes journey, risk, ack, notification, or budget state.
- **Availability outcomes (ALL return HTTP `200 OK`):**

| `availability` | Meaning & Behaviour |
|---|---|
| `OK` | Validated options returned (`alternatives` sorted `SAFE > WATCH > AT_RISK`, then earliest arrival, max `5`). |
| `NO_DESTINATION` | `destinationStation` omitted (`DESTINATION_MISSING`) or matches `interchangeStation` (`DESTINATION_EQUALS_INTERCHANGE`). Makes zero provider calls. |
| `NOT_ELIGIBLE` | Stopped, `COMPLETED_OUTCOME_UNKNOWN`, `RESOLVED_MADE`, `prod` non-`LIVE` (`DATA_MODE_NOT_ALLOWED`), `RESOLVED_MISSED_CONFIRMED` past `180` min window (`TERMINAL_WINDOW_EXPIRED`), or legacy `RESOLVED_MISSED` / unexpected status (`UNSUPPORTED_LEGACY_STATUS`, fail closed). Zero provider calls. |
| `NO_TRAINS_FOUND` | Covered route search returned zero raw candidate trains (`counts.candidates === 0`). |
| `NO_FEASIBLE_OPTIONS` | Provider returned candidates (`counts.candidates > 0`), but all were invalid, departed/cancelled, excluded, or negative raw margin (`listed === 0`). |
| `BUDGET_PROTECTED` | Live quota reserve floor (`>= 150`) or unsynchronized budget blocks upstream lookup (`BUDGET_PROTECTED`). |
| `UPSTREAM_UNAVAILABLE` | Upstream/recorded data unavailable, malformed provider data (`INVALID_PROVIDER_DATA`), 60s journey refresh cooldown (`REFRESH_COOLDOWN_ACTIVE`, `refreshCooldownActive: true`), label mismatch (`DATA_MODE_MISMATCH`), unknown/stale incoming arrival (`STALE_DATA`, `MISSING_ARRIVAL_A`, etc.), or live alternatives not enabled (`LIVE_ALTERNATIVES_NOT_ENABLED`); never falls back silently to `SIMULATED`/`RECORDED`. |

**Example 1 — `200 OK` (`SIMULATED`):**
```json
{
  "journeyId": "jrn_01...",
  "availability": "OK",
  "reasonCode": null,
  "message": {
    "en": "[SIMULATED] Found 4 feasible alternative trains from PNBE to NDLS. Check platform updates before boarding.",
    "hinglish": "[SIMULATED] PNBE se NDLS ke liye 4 alternative trains uplabdh hain. Board karne se pehle platform update zaroor check karein."
  },
  "dataLabel": "SIMULATED",
  "retrospective": false,
  "evaluatedAt": "2026-12-18T15:15:00+05:30",
  "fetchedAt": "2026-12-18T15:15:00+05:30",
  "cachedAt": "2026-12-18T15:15:00+05:30",
  "cacheAgeSeconds": 0,
  "partialCoverage": false,
  "unsearchedDates": [],
  "refreshCooldownActive": false,
  "basis": {
    "fromStation": "PNBE",
    "toStation": "NDLS",
    "boardingDate": "2026-12-18",
    "anchor": "ETA_A",
    "anchorAt": "2026-12-18T15:32:00+05:30",
    "anchorProvenance": "predicted",
    "requiredTransferMinutes": 25,
    "anchorBufferMinutes": 3,
    "horizonBufferMinutes": 0.85,
    "earliestFeasibleDepartureAt": "2026-12-18T15:57:00+05:30",
    "horizonUntil": "2026-12-19T03:15:00+05:30",
    "warnings": []
  },
  "counts": {
    "candidates": 8,
    "listed": 5,
    "truncated": 1,
    "departedOrCancelled": 2,
    "infeasible": 0,
    "invalid": 0,
    "excluded": 0
  },
  "alternatives": [
    {
      "rank": 1,
      "trainNumber": "99301",
      "trainName": "SIM Rajdhani Backup",
      "departureAt": "2026-12-18T16:20:00+05:30",
      "arrivalAtDestination": "2026-12-18T23:50:00+05:30",
      "arrivalProvenance": "predicted",
      "provenance": "predicted",
      "marginMinutes": 23,
      "bufferMinutes": 6.85,
      "pessimisticMarginMinutes": 16.15,
      "marginTier": "WATCH",
      "dataLabel": "SIMULATED",
      "reasons": ["MARGIN_WATCH", "DEPARTURE_PREDICTED"],
      "explanation": {
        "en": "Train 99301 departs PNBE at 16:20 IST (predicted departure), giving about 23 min margin after your 25 min transfer.",
        "hinglish": "Train 99301 PNBE se 16:20 IST par niklegi (expected departure), jisse 25 min transfer ke baad lagbhag 23 min margin milta hai."
      },
      "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
    }
  ],
  "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
}
```

**Example 2 — `200 OK` (`NO_DESTINATION`):**
```json
{
  "journeyId": "jrn_01...",
  "availability": "NO_DESTINATION",
  "reasonCode": "DESTINATION_MISSING",
  "message": {
    "en": "No destination station was set for this journey. Add your final destination after PNBE to search alternative trains.",
    "hinglish": "Is journey mein destination station set nahi hai. Alternative trains dekhne ke liye PNBE ke baad ka apna aakhiri station daalein."
  },
  "dataLabel": "SIMULATED",
  "retrospective": false,
  "evaluatedAt": "2026-12-18T15:15:00+05:30",
  "fetchedAt": null,
  "cachedAt": null,
  "cacheAgeSeconds": null,
  "basis": null,
  "counts": null,
  "alternatives": [],
  "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
}
```

**Example 3 — `200 OK` (`NOT_ELIGIBLE`):**
```json
{
  "journeyId": "jrn_01...",
  "availability": "NOT_ELIGIBLE",
  "reasonCode": "STOPPED_BY_USER",
  "message": {
    "en": "Monitoring for this journey was stopped, so alternatives are not active.",
    "hinglish": "Is journey ki monitoring band kar di gayi hai, isliye alternatives active nahi hain."
  },
  "dataLabel": "SIMULATED",
  "retrospective": false,
  "evaluatedAt": "2026-12-18T15:15:00+05:30",
  "fetchedAt": null,
  "cachedAt": null,
  "cacheAgeSeconds": null,
  "basis": null,
  "counts": null,
  "alternatives": [],
  "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
}
```

**Example 4 — `200 OK` (`NO_FEASIBLE_OPTIONS`):**
```json
{
  "journeyId": "jrn_01...",
  "availability": "NO_FEASIBLE_OPTIONS",
  "reasonCode": "NO_FEASIBLE_OPTIONS",
  "message": {
    "en": "Trains were found from PNBE, but none depart late enough to meet your required transfer time within the 12-hour window.",
    "hinglish": "PNBE se trains mili hain, lekin 12 ghante ke andar aapke transfer samay ke hisaab se koi feasible option nahi hai."
  },
  "dataLabel": "SIMULATED",
  "retrospective": false,
  "evaluatedAt": "2026-12-18T15:15:00+05:30",
  "fetchedAt": "2026-12-18T15:15:00+05:30",
  "cachedAt": "2026-12-18T15:15:00+05:30",
  "cacheAgeSeconds": 0,
  "partialCoverage": false,
  "unsearchedDates": [],
  "refreshCooldownActive": false,
  "basis": { "...": "valid AlternativesBasis" },
  "counts": {
    "candidates": 3,
    "listed": 0,
    "departedOrCancelled": 1,
    "infeasible": 2,
    "invalid": 0,
    "excluded": 0
  },
  "alternatives": [],
  "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
}
```

---

### 6. `POST /journeys/:id/acknowledge` (Protected — Phase 4A)
Record passenger acknowledgment ("Got it") in separate DynamoDB item `SK = ACK`. Requires `Authorization: Bearer <token>` or `X-Journey-Token: <token>` header (query-string `?token=` is rejected with `401`). Suppresses eligible equal/lower alerts and reminders for the episode, but **never** stops monitoring, marks transfer complete, or suppresses `MISSED_CONFIRMED`.

**Request body (optional when an active alert >= `WATCH` exists):**
```json
{
  "level": "CRITICAL",
  "episodeId": "ep_1",
  "notificationKey": "ESCALATION:ep_1:CRITICAL:3"
}
```
- Returns `400 INVALID_ACTION` for unknown `notificationKey`, unknown `episodeId`, or attempting to escalate acknowledgement above observed alerts/risk.

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "ack": {
    "journeyId": "jrn_01...",
    "ackedLevel": "CRITICAL",
    "ackedEpisodeId": "ep_1",
    "ackedNotificationKey": "ESCALATION:ep_1:CRITICAL:3",
    "ackedAt": "2026-12-17T17:04:00+05:30",
    "ackVersion": 1,
    "updatedAt": "2026-12-17T17:04:00+05:30"
  },
  "updated": true,
  "note": "Acknowledgement recorded in SK=ACK. Transfer completion is not assumed and monitoring continues."
}
```

---

### 7. `POST /journeys/:id/stop` (Protected — Phase 4A)
Explicitly and idempotently stop monitoring the journey (`status = STOPPED_BY_USER`, removing `GSI1` keys; preserves existing terminal statuses such as `RESOLVED_MISSED_CONFIRMED` or `COMPLETED_OUTCOME_UNKNOWN`). Requires `Authorization: Bearer <token>` or `X-Journey-Token: <token>` header.

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "status": "STOPPED_BY_USER",
  "updatedAt": "2026-12-17T17:15:00+05:30",
  "stopped": true
}
```

---

### 7b. `GET /journeys/:id/notifications` (Protected — Phase 4A)
Paginated, redacted notification history and Phase 4A dashboard deliveries (`limit` 1..50, default 20; optional `cursor`). Requires `Authorization: Bearer <token>` or `X-Journey-Token: <token>` header. Strips `claimToken`, `tokenHash`, and internal secrets.

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "status": "ACTIVE",
  "ack": null,
  "notifications": [
    {
      "notificationKey": "ESCALATION:ep_1:CRITICAL:3",
      "episode": "ep_1",
      "level": "CRITICAL",
      "alertKind": "ESCALATION",
      "status": "SENT",
      "channel": "DASHBOARD",
      "messageText": "...",
      "createdAt": "2026-12-17T17:03:00+05:30",
      "sentAt": "2026-12-17T11:33:01.000Z",
      "deliveredAt": "2026-12-17T11:33:01.000Z",
      "retryCount": 0
    }
  ],
  "dashboardNotifications": [
    {
      "journeyId": "jrn_01...",
      "notificationKey": "ESCALATION:ep_1:CRITICAL:3",
      "episode": "ep_1",
      "level": "CRITICAL",
      "alertKind": "ESCALATION",
      "messageText": "...",
      "availableAt": "2026-12-17T11:33:01.000Z",
      "channel": "DASHBOARD",
      "externalDeliveryStatus": "NOT_APPLICABLE_PHASE_4A"
    }
  ]
}
```

---

### 7c. `POST /journeys/:id/telegram/link` (Protected — Phase 4B / Dev Mock)
Generate a fresh 15-minute, cryptographically random, single-use Telegram deep link for an `ACTIVE` journey. Requires `Authorization: Bearer <token>` or `X-Journey-Token: <token>` header. Returns `400` if the journey is no longer `ACTIVE`. Never exposes journey tokens or `telegramChatId`.
In credential-free `dev:stack` (`SIMULATED`) mode, preserves all response fields cleanly and returns `"mock": true` with a nonfunctional placeholder link (`?start=mock_dev_link_not_active`) without writing real binding codes.

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "telegramDeepLink": "https://t.me/FogModeAlertsBot?start=<binding_code>",
  "expiresAt": "2026-12-17T11:45:00.000Z",
  "expiresInSeconds": 900
}
```

**Supported Telegram Bot Commands (`@FogModeAlertsBot`):**
- `/start <binding_code>` — atomically validates & consumes the single-use hashed binding code (15m TTL) and links the chat to the journey.
- `/status` — lists linked active/recent journeys for the chat with risk levels and data labels (`LIVE | RECORDED | SIMULATED`).
- `/stop` or `/stop <journeyId>` — stops monitoring the owned active journey (`STOPPED_BY_USER`), prompting for `<journeyId>` if multiple active journeys exist.
- `/help` — lists available commands.
- Inline `"Got it"` (`ack:<journeyId>:<episode>:<level>`) — verifies chat ownership, records `SK = ACK` via `acknowledgeJourney`, suppresses equal/lower repeats & CRITICAL reminders while keeping higher-severity alerts (`MISSED_CONFIRMED`) active.
- Inline `"View Alternatives"` / `"Alternatives dekhein"` (`alt:<journeyId>:<episode>:<level>`) — verified against private chat ID, bound `telegramChatId`, `SENT` notification + matching positive integer `telegramMessageId`, active episode (or `RESOLVED_MISSED_CONFIRMED` within the 180-minute terminal window with a confirmed `MISSED` alert; legacy `RESOLVED_MISSED` and all other statuses fail closed as `NOT_ELIGIBLE` (`UNSUPPORTED_LEGACY_STATUS`) before provider creation or lookup); invokes the shared cached `getJourneyAlternatives()` pipeline without changing ACK, alert state, or monitoring lifecycle, and replies with up to 3 ranked trains (with explicit IST date across midnight, transfer margin, provenance, data label, and seat disclaimer).

---

### 8. `GET /health`
System, watchdog, budget, and queue-depth diagnostics endpoint.

**Response (`200 OK`):**
```json
{
  "ok": true,
  "profile": "demo",
  "storageMode": "in-memory",
  "tickLastProcessedAt": "2026-12-17T12:40:00+05:30",
  "monitorStalled": false,
  "watchdog": {},
  "queueDepth": 0,
  "apiBudgetCycleKey": "2026-12-14",
  "providerLimit": 500,
  "internalUsed": 0,
  "reserveFloor": 150,
  "usableRemaining": 350,
  "lastSyncedAt": null,
  "budgetIsSynced": false,
  "apiBudgetUsed": 0,
  "apiBudgetLimit": 500,
  "apiBudgetRemaining": 350
}
```

---

## Deferred / Not Implemented Endpoints (`404 ROUTE_NOT_FOUND`)

The four routes below are **not implemented** in [`backend/handlers/api.ts`](../backend/handlers/api.ts) or [`template.yaml`](../template.yaml) and currently return `404 ROUTE_NOT_FOUND`:

- **`GET /stations?q=`** *(deferred)*: Planned cached station autocomplete ( intentionally omitted to preserve RailRadar quota; Setup validates typed station codes directly).
- **`GET /trains/:number?date=YYYY-MM-DD`** *(deferred)*: Planned standalone single-train cached lookup (`POST /journeys` + monitoring handles train fetching instead).
- **`GET /demo/scenarios`** *(deferred)*: Not used at runtime. Interactive **Replay** operates purely client-side inside `frontend/src/replay/` using synthetic scenarios bundled at build time via `frontend/vite.config.ts`.
- **`POST /demo/replay`** *(deferred)*: Not used at runtime. All as-of replay frame reconstruction, profile switching, stale-feed checks, and alert policy previews execute deterministically in browser TypeScript (`frontend/src/replay/engine.ts` + `shared/engine/`).
