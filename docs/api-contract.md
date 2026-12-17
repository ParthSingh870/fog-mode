# Fog Mode API Contract

Base URL (local dev): `http://127.0.0.1:3001` (`npm run api:dev`) or `http://127.0.0.1:3000` (`sam local start-api`).
All handlers share identical Zod schemas and JSON envelopes.

## Common Conventions

- **Timestamps:** ISO-8601 strings with explicit timezone offset (primarily `+05:30` IST).
- **Input sanitisation:** All string inputs (`trainANumber`, `trainBNumber`, dates, station codes) are trimmed before validation (prevents whitespace bugs such as trailing `%09` tabs).
- **Data honesty:** Every train/risk/alternative/replay payload includes `label` (`LIVE | RECORDED | SIMULATED`), `provenance` (`observed | predicted | derived | scheduled`), and timestamp/age fields.
- **Auth on mutations:** `POST /journeys` returns a one-time `token`. Endpoints marked `(token required)` accept `Authorization: Bearer <token>` or `X-Journey-Token: <token>`. The backend stores only `tokenHash` (SHA-256).
- **Error envelope:**
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Human-readable explanation"
    }
  }
  ```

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
  "telegramDeepLink": "https://t.me/<bot>?start=jrn_01...",
  "journey": { "...": "Journey public summary" }
}
```

---

### 2. `GET /journeys/:id`
Return current journey state, both train summaries at the interchange (with `label`, `provenance`, `sourceUpdatedAt`, `ageMinutes`), and optional weather context chip.

**Response (`200 OK`):**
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
    "status": "ACTIVE",
    "nextCheckAt": "2026-12-10T11:30:00+05:30"
  },
  "trainASummary": {
    "label": "RECORDED",
    "sourceUpdatedAt": "2026-12-10T17:27:48+05:30",
    "ageMinutes": 2,
    "interchangeCall": { "...": "StationCall" }
  },
  "trainBSummary": {
    "label": "RECORDED",
    "sourceUpdatedAt": "2026-12-10T18:08:43+05:30",
    "ageMinutes": 1,
    "interchangeCall": { "...": "StationCall" }
  },
  "weather": {
    "stationCode": "PNBE",
    "lowVisibility": true,
    "source": "open-meteo",
    "provenance": "archived-model",
    "disclaimer": "Low visibility forecast near Patna Jn. Railway updates may change."
  }
}
```

---

### 3. `GET /journeys/:id/risk`
Return latest `RiskEvaluation`, naive Train-A-only comparison, and templated explanation (`en` and `hinglish`).

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "evaluation": {
    "level": "WATCH",
    "availableMinutes": 40.92,
    "marginMinutes": 15.92,
    "totalBufferMinutes": 0,
    "pessimisticMarginMinutes": 15.92,
    "naiveAvailableMinutes": 2.2,
    "naiveLevel": "CRITICAL",
    "reasons": ["BOTH_TRAINS_DELAYED", "WATCH_BUFFER_TIGHT"],
    "dataLabel": "RECORDED",
    "evaluatedAt": "2026-12-10T18:09:00+05:30",
    "stale": false
  },
  "explanation": {
    "en": "12367 reaches PNBE about 40 min late. 20801 also runs about 39 min late. You have 40 min 55 s; you need 25 min. Keep watching.",
    "hinglish": "12367 PNBE lagbhag 40 min late pahunch rahi hai. 20801 bhi lagbhag 39 min late hai. Aapke paas 40 min 55 s hain; aapko 25 min chahiye. Nazar rakhein."
  }
}
```

---

### 4. `GET /journeys/:id/history`
Return chronological risk evaluations, policy transitions, and notification records (audit trail).

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "history": [],
  "notifications": []
}
```

---

### 5. `GET /journeys/:id/alternatives`
Return validated alternative trains departing the interchange toward `destinationStation` (cached for 10 min; live enrichment capped at top 2-3 candidates).

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "cachedAt": "2026-12-10T17:10:00+05:30",
  "seatDisclaimer": "Seat availability not verified. Book on the official railway platform.",
  "alternatives": [
    {
      "trainNumber": "12309",
      "trainName": "RJPB TEJAS RAJ",
      "departureAt": "2026-12-10T19:37:50+05:30",
      "provenance": "observed",
      "marginMinutes": 105,
      "marginTier": "SAFE",
      "dataLabel": "RECORDED",
      "seatDisclaimer": "Seat availability not verified. Book on the official railway platform."
    }
  ]
}
```

---

### 6. `POST /journeys/:id/acknowledge` (token required)
Record passenger acknowledgment ("Got it"). Suppresses duplicate alerts at or below `ackedLevel`, but **never** closes the journey.

**Request body (optional):**
```json
{
  "level": "CRITICAL"
}
```

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "ackedLevel": "CRITICAL",
  "ackedAt": "2026-12-10T17:12:00+05:30",
  "status": "ACTIVE"
}
```

---

### 7. `POST /journeys/:id/stop` (token required)
Explicitly stop monitoring the journey.

**Response (`200 OK`):**
```json
{
  "journeyId": "jrn_01...",
  "status": "STOPPED",
  "stoppedAt": "2026-12-10T17:15:00+05:30"
}
```

---

### 8. `GET /stations?q=`
Autocomplete station search (cached). Query `q` is trimmed and requires at least 2 characters.

**Response (`200 OK`):**
```json
{
  "query": "PNBE",
  "stations": [
    { "code": "PNBE", "name": "PATNA JN" }
  ]
}
```

---

### 9. `GET /trains/:number?date=YYYY-MM-DD`
Budget-aware cached train snapshot summary (returns `label`, `sourceUpdatedAt`, `calls`). Returns `503` or `UNKNOWN` indicator if budget reserve floor is reached and cache misses.

---

### 10. `GET /demo/scenarios`
List available `RECORDED` (as-of reconstruction) and `SIMULATED` replay scenarios. No API key or login required.

**Response (`200 OK`):**
```json
{
  "scenarios": [
    {
      "id": "patna-2026-12-10",
      "title": "10 Dec 2026: 12367 -> 20801 at Patna Jn (PNBE)",
      "label": "RECORDED",
      "note": "Reconstructed from observed timestamps. Not recorded live predictions."
    }
  ]
}
```

---

### 11. `POST /demo/replay`
Run an as-of reconstruction replay for a scenario and passenger transfer profile.

**Request body:**
```json
{
  "scenarioId": "patna-2026-12-10",
  "requiredTransferMinutes": 25,
  "language": "en"
}
```

**Response (`200 OK`):**
```json
{
  "scenarioId": "patna-2026-12-10",
  "label": "RECORDED",
  "disclaimer": "Reconstructed from observed timestamps. Not recorded live predictions.",
  "frames": []
}
```

---

### 12. `GET /health`
System and watchdog health endpoint.

**Response (`200 OK`):**
```json
{
  "ok": true,
  "profile": "demo",
  "tickLastProcessedAt": "2026-12-17T12:40:00+05:30",
  "monitorStalled": false,
  "queueDepth": 0,
  "apiBudgetUsed": 0,
  "apiBudgetLimit": 500,
  "apiBudgetRemaining": 500
}
```
