# Fog Mode Risk Engine, Alert Policy & Alternatives Algorithm

This document describes the deterministic risk classification (`evaluate()`), stateful notification policy (`decide()`, updated through B7.2A), delivery-time outbox revalidation (`outboxService.ts`), and backup alternatives ranking used by Fog Mode. Zero LLMs, zero randomness, and zero uncontrolled wall-clock dependencies exist in any decision path.

---

## 1. Two-Train Risk Evaluation (`shared/engine/evaluate.ts`)

For incoming Train A arriving at interchange `S` and connecting Train B departing `S`:

1. **Timestamp Provenance Selection:** Observed > Predicted > Derived (`scheduled + delay`). Scheduled-only timestamps never produce `SAFE` (`UNKNOWN` / `NOT_TRACKED_YET`).
2. **Freshness & Causality Gates (Live Mode):**
   - Missing or invalid `sourceUpdatedAt` -> `UNKNOWN` (`MISSING_SOURCE_FRESHNESS`, `stale: true`).
   - Source timestamp ahead of `now + 2 min` -> `UNKNOWN` (`FUTURE_SOURCE_TIMESTAMP`, `stale: true`).
   - Observed arrival/departure event ahead of `now + 2 min` -> `UNKNOWN` (`INVALID_FUTURE_OBSERVED_EVENT`).
   - Snapshot age or predicted time elapsed beyond threshold -> `UNKNOWN` (`STALE_DATA` / `EXPIRED_PREDICTION`).
   - Cancelled or terminated train -> `UNKNOWN`.
   - Mixed `LIVE` / `RECORDED` / `SIMULATED` labels -> `UNKNOWN` (`MIXED_DATA_LABELS`).
3. **Second-Level Time Metrics (No Pre-Classification Rounding):**
   - `connectionGapMinutes = (etdB - etaA) / 60s`
   - `marginMinutes = connectionGapMinutes - requiredTransferMinutes`
   - `timeUntilDepartureMinutes = (etdB - now) / 60s`
   - `tierBufferMinutes = etaABuffer + etdBBuffer` (`0` observed, `3` predicted, `8` derived; Train A buffer drops to `0` once observed arrived in live mode)
   - `horizonBufferMinutes = clamp(0, 10, 0.05 * minutesUntilEtaA)`
   - `pessimisticMarginMinutes = marginMinutes - (tierBufferMinutes + horizonBufferMinutes)`
4. **Thresholds:**
   - `SAFE`: `pessimisticMargin >= 30`
   - `WATCH`: `10 <= pessimisticMargin < 30`
   - `AT_RISK`: `0 <= pessimisticMargin < 10`
   - `CRITICAL`: `pessimisticMargin < 0`
   - Once Train A has an `observed` arrival in live mode (`transferCompleted !== true`), `transferState` becomes `'ARRIVED_PROGRESS_UNKNOWN'`, `etaABuffer` drops to `0`, and `horizonBuffer` clamps to `0`. `evaluate()` preserves `level = classifyMargin(pessimisticMarginMinutes)` (computed from the buffered original connection gap, **not** `classifyMargin(timeUntilDeparture - totalBuffer)`), preventing artificial countdown-only `WATCH -> AT_RISK -> CRITICAL` escalations solely because `now` approaches `etdB`. After arrival, an overdue unconfirmed departure with a SAFE or WATCH gap gives `UNKNOWN` (`DEPARTURE_DUE_UNCONFIRMED`) until stronger evidence or an earlier data-quality gate applies. AT_RISK and CRITICAL gaps retain their original severity. Exactly zero minutes remains due now. When explicit `transferCompleted === true` (`'TRANSFER_CONFIRMED'`) is supplied, evaluation uses `timeUntilDepartureMinutes - totalBufferMinutes`.
   - **Post-Arrival Passenger Messaging (`shared/engine/messages.ts`):** For `'ARRIVED_PROGRESS_UNKNOWN'`, explanations display **remaining time until departure (`timeUntilDepartureMinutes`)** separately from the historical connection gap—never reassuring a passenger with little remaining time as comfortable or presenting the original gap as remaining time. Exact zero remaining time (`timeUntilDepartureMinutes === 0`) states that departure is due now and remains unconfirmed (`remMins < 0` uses overdue unconfirmed departure wording).
5. **MISSED_CONFIRMED, MISSED_ESTIMATED & Unknown Boarding Outcomes (`B_DEPARTED_OUTCOME_UNKNOWN`):**
   - **`MISSED_CONFIRMED`:** Train B has `observed` departure AND Train A has `observed` arrival **strictly after** Train B (`etaA > etdB`). Immediately sets `closeStatus = 'RESOLVED_MISSED_CONFIRMED'`.
   - **`MISSED_ESTIMATED`:** Train B has `observed` departure AND Train A has a fresh trustworthy `predicted` or `derived` arrival **strictly after** Train B (`etaA > etdB`), without stale/expired evidence. Uses cautious wording (*"Your connection may have been missed."* / *"Aapki connecting train shayad chhoot gayi hai."*) and keeps the journey `ACTIVE`.
   - **Unknown Boarding Outcome (`B_DEPARTED_OUTCOME_UNKNOWN`):** In `live` mode, when Train B has an `observed` departure (`now >= etdB`) and `etaA <= etdB` (`transferState = 'CONNECTING_DEPARTED'`), evaluation returns `UNKNOWN` (not `MISSED` and not `SAFE`):
     - **Equal observed timestamps (`etaA === etdB`):** `formatDepartureOutcomeText()` explicitly reports that both trains recorded their respective arrival and departure at the exact same IST timestamp without falsely claiming B departed after A arrived.
     - **Observed vs. estimated Train A arrival:** `formatDepartureOutcomeText()` explicitly distinguishes *"observed arrival"* from *"estimated (predicted/derived) arrival"*.
     - **Single post-departure notice (`departureOutcomeUnknownNotified`):** `decide()` emits at most **one** `UNKNOWN_NOTICE` (`reason: 'B_DEPARTED_OUTCOME_UNKNOWN'`) for the departed-outcome state rather than repeating outage alerts every `30` minutes after departure.

---

## 2. Deterministic Alert Policy (`shared/engine/policy.ts`, `shared/engine/policyConfig.ts`)

A change in `evaluate().level` does **not** automatically emit a notification. `decide()` separates evaluated risk from confirmed alert state:

1. **Source Freshness Monotonicity:**
   - Only evaluations where `!evaluation.stale`, both `sourceUpdatedAtA` and `sourceUpdatedAtB` are valid, neither regresses behind previously recorded `lastSourceUpdatedAtA/B`, and at least one strictly advances count as `isFreshUpdate = true`.
   - Repeated cache reads (`fetchedAt` advances with identical `sourceUpdatedAt`), stale reads, and duplicate logical ticks never increment confirmation or recovery counts.
2. **Escalation Rules:**
   - Initial baseline `UNKNOWN -> SAFE` establishes `confirmedLevel = 'SAFE'` silently without incrementing `pendingWatchCount`.
   - `WATCH`: requires **2 consecutive fresh** evaluations at `WATCH` or higher.
   - `AT_RISK`: requires **2 consecutive fresh** evaluations at `AT_RISK` or higher. Prior `WATCH` ticks never count toward `AT_RISK`: `SAFE -> WATCH #1 -> AT_RISK #1` confirms `WATCH` (opening `ep_1`) and sets `pendingAtRiskCount = 1`, requiring one more fresh `AT_RISK` evaluation to confirm `AT_RISK`.
   - `CRITICAL`: notifies **immediately** on the first reliable evaluation (even if time-driven without a cache refresh), bypassing two-confirmation delay and ordinary cooldown.
   - `MISSED_ESTIMATED`: strictly requires `isFreshUpdate && !ev.stale` (`CACHED_READ_NO_ESTIMATED_MISS` otherwise, preserving `confirmedLevel`, episode state, `reminders`, and `monitorService.ts` `lastRisk`); notifies **immediately** once per episode and keeps journey `ACTIVE`. If newer fresh non-stale evidence (`isFreshUpdate && !ev.stale`) later disproves it, emits `ESTIMATED_MISSED_CLEARED` without claiming the passenger boarded; cached, out-of-order, or stale reads return `CACHED_READ_NO_CLEARANCE` without clearing the miss, resetting reminders, closing the episode, or overwriting `lastRisk`. Rejected ticks still record an internal `RISK#` audit entry tagged `assessmentDisposition: 'REJECTED'`, which `GET /journeys/:id/history` excludes (alongside legacy `CACHED_READ_NO_CLEARANCE` / `CACHED_READ_NO_ESTIMATED_MISS` rows) via bounded cursor pagination (`historyHasMore`, `historyNextCursor`), while `GET /journeys/:id` and `GET /journeys/:id/risk` deterministically project read-time evidence age, departure-dependent countdowns/B7R-01 status, prediction expiry, and `STALE_DATA` (`> 15` minutes) without fabricating `evaluatedAt` or mixing rejected/TTL-expired snapshots.
   - `MISSED_CONFIRMED`: notifies **immediately**, bypasses `ACK` and cooldown, and transitions journey to `RESOLVED_MISSED_CONFIRMED`.
3. **Cooldown, Reminders, Recovery & Episodes:**
   - **Per-level cooldown (`15` min default):** suppresses repeated alerts at the same level near classification boundaries (`WATCH` / `AT_RISK`); higher-severity escalations bypass ordinary cooldown.
   - **CRITICAL reminders (`+5` min, `+10` min):** anchored on earliest delivered `CRITICAL` escalation timestamp (`criticalDeliveredAt`), at most 1 per tick and strictly capped at `maxCriticalRemindersPerEpisode = 2` per active episode (`REMINDER:ep_k:CRITICAL:1` and `:2`). Intermediate step-downs (`CRITICAL -> AT_RISK/WATCH`) and same-episode `CRITICAL` re-escalations preserve `reminders` so used reminder keys are never regenerated; `reminders` resets only when the episode closes (`SAFE`) or a new episode (`ep_{k+1}`) opens. Suppressed by `ACK`, recovery, or step-down.
   - **Recovery, Confirmed `WATCH` Improvements & Intermediate Step-Downs:**
     - Any **2 consecutive fresh downward evaluations** strictly below `confirmedLevel` (`evalSev < confSev`) confirm a downward transition to **`worstRecoveryTarget`** — the **higher-risk (higher-severity)** level across the two qualifying evaluations (`max(SEVERITY[pendingRecoveryLevel], SEVERITY[ev.level])`, while preserving active-episode `reminders`).
     - As a consequence of `worstRecoveryTarget` selection (verified directly on `decide()` from `CRITICAL` with delivered actionable warning): `CRITICAL -> WATCH -> WATCH`, `CRITICAL -> WATCH -> SAFE`, and `CRITICAL -> SAFE -> WATCH` all resolve `worstRecoveryTarget = 'WATCH'` (emitting `CONFIRMED_IMPROVEMENT_TO_WATCH`), whereas only `SAFE -> SAFE` (`CRITICAL -> SAFE -> SAFE`) resolves `worstRecoveryTarget = 'SAFE'` (closing the episode). Similarly, `CRITICAL -> AT_RISK -> WATCH` resolves `worstRecoveryTarget = 'AT_RISK'`.
     - **Intermediate `CRITICAL -> AT_RISK` step-downs (`CONFIRMED_INTERMEDIATE_STEP_DOWN_NO_NOTIFY`):** Because `AT_RISK` remains actionable, `confirmedLevel` updates silently without emitting a recovery alert.
     - **Confirmed Improvement to `WATCH` (`CONFIRMED_IMPROVEMENT_TO_WATCH`):** When `worstRecoveryTarget === 'WATCH'` in an active episode where `actionableWarningSeq > lastImprovementActionableSeq` AND at least one actionable `CRITICAL`/`AT_RISK` warning was delivered (`SENT`) in that cycle, `decide()` emits a confirmed improvement alert (`action: 'NOTIFY_RECOVERY'`, `alertKind: 'RECOVERY'`, `notifyLevel: 'WATCH'`, key `RECOVERY:<ep>:WATCH:<impSeq>`, Telegram header `FOG MODE CONNECTION IMPROVED`). **Delivery-timing rule:** downward confirmation counting (`pendingRecoveryCount`) runs on fresh downward checks even if the prior warning is still pending; prior delivery eligibility (`hasDeliveredActionableAlertInEpisode`) is checked at **confirmation time** (the 2nd qualifying downward evaluation) and re-checked per channel at outbox **delivery time**, so both downward observations do **not** have to occur strictly after delivery. Unlike `SAFE` recovery, `WATCH` improvement keeps `episodeActive = true` (retaining `reminders` and episode ACK scope) and uses non-complacent wording (*"The transfer is still tight"*). Episodes that only ever saw `WATCH` never trigger an improvement alert (`CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING`). Multiple genuine deterioration -> improvement cycles inside one active episode track monotonic `actionableWarningSeq` and `improvementSeq` (`RECOVERY:<ep>:WATCH:1`, `:2`, ...).
     - **Confirmed Recovery to `SAFE` (`CONFIRMED_RECOVERY_TO_SAFE`):** When `worstRecoveryTarget === 'SAFE'`, closes the active episode (`episodeActive = false`), resets `reminders`, `actionableWarningSeq`, and `improvementSeq`, and sends `'RECOVERY'` (`RECOVERY:<ep>:SAFE`) **only** if a non-`UNKNOWN` alert in that episode was delivered on the channel (`SENT`).
   - **New episodes:** deterioration after confirmed recovery opens `ep_2` (`ep_3`, ...), ensuring deterministic notification keys (`ESCALATION:ep_k:LEVEL:seq`, `RECOVERY:ep_k:SAFE`, `RECOVERY:ep_k:WATCH:seq`, `REMINDER:ep_k:CRITICAL:n`, etc.) never collide with prior episodes on the same calendar date.
   - **`UNKNOWN` handling & 30-min flood cooldown:** preserves `confirmedLevel`, clears incomplete pending streaks, never counts as recovery, emits at most **once** for post-departure `B_DEPARTED_OUTCOME_UNKNOWN` (`departureOutcomeUnknownNotified`), and gates ordinary `UNKNOWN_NOTICE` alerts to active high-risk (`>= WATCH`) or `< 90 min` before interchange. Ordinary outages emit max once per uninterrupted outage (`unknownNoticeActive`), suppress subsequent intermittent outage notices inside `unknownCooldownMinutes = 30` (`lastUnknownNotifiedAt`, preserved across temporary fresh updates and `SAFE` episode closures), and become eligible once if a new outage persists past the 30-minute boundary. Dashboard risk still reflects `UNKNOWN` immediately whenever data is unreliable, and higher-severity `CRITICAL` / `MISSED` escalations remain immediate.
4. **Maximum Monitoring Window Deadline:**
   - Unresolved monitoring expires at `max(scheduledDepartureB, min(expectedDepartureB, scheduledDepartureB + 720m)) + 180m` (or `createdAt + 48h` when departure schedule/prediction is unavailable) and closes cleanly as `COMPLETED_OUTCOME_UNKNOWN`.

---

## 3. Transactional Outbox, Sparse GSI1 & ACK Concurrency

- **Atomic Outbox Enqueue:** `commitTickEvaluation()` atomically commits `Journey META`, `RiskHistory` (`SK = RISK#<timestampUtc>`), `TickDedupe` (`SK = TICK#<tickId>`), `SK = ACK` `expectedAckVersion` condition check (`ConditionCheck` in DynamoDB `TransactWriteCommand`), and `NotificationRecord` (`schemaVersion: 2`, `status: 'PENDING'`, `gsi1pk = 'OUTBOX_PENDING'`, `gsi1sk = '<nextAttemptAtUtc>#<createdAtUtc>#<outboxKey>'`) under the journey's active `leaseToken` and `leaseExpiresAt > :commitNowUtc`.
- **Independent Outbox Worker (`backend/services/outboxService.ts`, `backend/workers/outboxWorker.ts`):**
  - Discovers eligible `PENDING` / due `FAILED` / expired `CLAIMED` items using sparse `GSI1` with inclusive boundary `gsi1sk <= '${nowUtcIso}~'`.
  - Transitions claimed items' `gsi1sk` to `claimExpiresAtUtc` so in-flight deliveries never starve waiting pending notifications behind them, and strips `gsi1pk`/`gsi1sk` completely on terminal `SENT`, `SUPPRESSED`, or `PERMANENT_FAILED`.
  - Legacy pre-outbox `NOTIF#` records without `schemaVersion: 2` are strictly ignored by outbox queries and conditional claims.
  - **Delivery-Time Authoritative Revalidation & Per-Channel `WATCH` Improvement Gating:** Before delivering, `outboxService.ts` re-checks authoritative `Journey` status, `SK = ACK`, `alertState`, and `lastRisk`; retries transient errors with bounded backoff (`15s`, `60s`, `300s`) up to `maxAttempts` (`3`). For pending `RECOVERY:<ep>:WATCH:<impSeq>` improvements, `evaluateSuppressionReason()` and `hasChannelActionableWarningInCycle()` enforce per-channel safety:
    - Each channel (`DASHBOARD`, `TELEGRAM`) must have at least one `SENT` actionable `CRITICAL`/`AT_RISK` `ESCALATION` or `REMINDER` strictly in the current warning cycle before the improvement (`SUPPRESSED_IMPROVEMENT_NO_PRIOR_CHANNEL_WARNING` if missing), preventing a downstream channel recovery notice when its prior warning failed or was never sent.
    - Pending `:WATCH:n` intents are suppressed at delivery time if superseded by a newer `improvementSeq` or newer actionable warning (`SUPPRESSED_BY_SUPERSEDED_IMPROVEMENT`), if the episode closed or drifted away from confirmed `WATCH` (`SUPPRESSED_BY_RENEWED_ESCALATION`), if latest risk evaluation is missing/stale (`SUPPRESSED_MISSING_OR_STALE_EVALUATION`), if Train B has departed (`SUPPRESSED_BY_CONNECTING_DEPARTED`), if latest raw risk deteriorated to `AT_RISK`/`CRITICAL`/`MISSED` (`SUPPRESSED_BY_LATEST_RISK_DETERIORATION`), if currently `UNKNOWN` (`SUPPRESSED_WHILE_UNKNOWN`), or if ACKed/stopped/confirmed missed.
- **Channel Scope:** `outboxService.ts` always delivers locally to `DashboardSink` (`DASH#<notificationKey>`, `externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A'` on dashboard-only runs) without requiring external credentials, and optionally dispatches to `TelegramOutboxSink` (`TELEGRAM` via `@FogModeAlertsBot`) when Telegram delivery is configured and the journey has a linked chat.

---

## 4. Backup Alternatives Ranking (`shared/engine/alternatives.ts`, `shared/engine/alternativesConfig.ts`, `backend/services/alternativesService.ts`)

1. **Anchor & Horizon:**
   - Future or equal `etaA` (`>= now`, excluding unreliable future observed arrivals in live mode) anchors at `ETA_A` with `tierBuffer = ENGINE_CONFIG.tierBufferMinutes[provenance]` and `horizonBuffer = clamp(0, 10, 0.05 * minutes(anchorAt - now))`.
   - Past `observed` `etaA` anchors at `NOW` (`TRAIN_A_ALREADY_ARRIVED`, anchor buffer `0`); missing/invalid or past predicted `etaA` anchors at `NOW` (`TRAIN_A_ARRIVAL_UNKNOWN`, `'derived'` anchor buffer `8` min).
   - Search horizon cuts off strictly at `now + 12 h` (`horizonHours = 12`).
2. **Margin & Finite Scheduled Buffer Formula:**
   - `rawMargin = (departure - anchorAt) / 60s - requiredTransferMinutes` (candidates with `rawMargin < 0` are excluded as `infeasible`).
   - `buffer = anchorTierBuffer + candidateTierBuffer + horizonBuffer`.
   - `candidateTierBuffer`: `0` (`observed`), `3` (`predicted`), `8` (`derived`), **`15` (`scheduledOnlyBufferMinutes`, "our heuristic")**. Notice we intentionally do **not** reuse `ENGINE_CONFIG.tierBufferMinutes.scheduled = Infinity` here: primary connection monitoring classifies scheduled-only legs as `UNKNOWN`, whereas backup timetable ranking must compare schedule-only trains against live trains using a stiff finite `15`-minute penalty rather than yielding `NaN` or `-Infinity`.
   - `pessimisticMargin = rawMargin - buffer` (classified on unrounded values; numeric fields rounded to `<= 2` decimals, prose rounded to whole minutes):
     - `pessimisticMargin >= 30` -> `SAFE` (`MARGIN_SAFE`)
     - `pessimisticMargin >= 10` -> `WATCH` (`MARGIN_WATCH`)
     - `pessimisticMargin < 10` -> `AT_RISK` (`MARGIN_TIGHT`, plus `MARGIN_ONLY_WITHOUT_BUFFER` whenever `rawMargin >= 0 && pessimisticMargin < 0` with explicit buffer-uncovered warning in English and Hinglish).
3. **Validation, Exclusions & Sorting:**
   - Invalid station pairs, wrong `dataLabel`, invalid/calendar-bad/timezone-missing timestamps, wrong IST boarding date, bad destination arrival chronology, observed departures in live mode (even inside skew), and future observed values in live mode count toward `counts.invalid` (never treated as zero trains).
   - Excludes `trainANumber`/`trainBNumber`, cancelled/departed/`<= now` (`departedOrCancelled`), beyond `+12h`, and duplicate `(trainNumber, departureInstant)`.
   - Sorts by tier (`SAFE > WATCH > AT_RISK`), then earlier `arrivalAtDestination` (missing arrival last in tier), earlier `departureAt`, and `trainNumber` ascending; keeps top `5` (`maxListed`).
4. **Eligibility Matrix & Retrospective `RECORDED` Mode:**

| `journey.status` | Eligibility |
|---|---|
| `ACTIVE` | Eligible (blocked in `prod` if `dataMode !== 'LIVE'`) |
| `RESOLVED_MISSED_CONFIRMED` | Eligible within `0..180` min of closure (`closedAt ?? lastCheckedAt ?? updatedAt`; unresettable by metadata edits); then `TERMINAL_WINDOW_EXPIRED` |
| `RESOLVED_MISSED`, unexpected status | `NOT_ELIGIBLE` (`UNSUPPORTED_LEGACY_STATUS`, fail closed) |
| `STOPPED`, `STOPPED_BY_USER` | `NOT_ELIGIBLE` (`STOPPED_BY_USER`) |
| `COMPLETED_OUTCOME_UNKNOWN` | `NOT_ELIGIBLE` (`COMPLETED_OUTCOME_UNKNOWN`) |
| `RESOLVED_MADE` | `NOT_ELIGIBLE` (`CONNECTION_ALREADY_MADE`) |

- **Retrospective `RECORDED` note:** Activated **only** when trusted local `RECORDED` evaluation produces `retrospectiveNote` (never by a user parameter). Anchors `now` to `evaluation.evaluatedAt` (Train A's observed arrival on archival replay) and allows `observed` future departures/arrivals from the historical sample while labelling every response `retrospective: true` (`RETROSPECTIVE_RECORDED`).
5. **B2b Live `/v1/trains/between` Normalisation, Cache, Cooldown & Midnight Coverage:**
   - **Normaliser (`backend/services/trainsBetweenNormaliser.ts`):** Converts `from.departure` (`HH:mm` IST on `boardingDate`) and `to.arrival` (`boardingDate + (to.day - from.day)`) into explicit `+05:30` ISO instants. Classifies `departed` (`departed: true`, excluded), `at-station` (predicted `expectedDepartureTime` or non-overdue scheduled), `upcoming` (predicted `expectedDepartureTime` or consistent lower-bound scheduled; **never** promotes `expectedArrivalTime` to departure and drops rows whose predicted arrival already exceeds scheduled departure), `not-running` (omitted without marking cancelled), `cancelled`/`terminated`, and unknown/missing live statuses.
   - **DynamoDB Cache & Cooldown (`backend/repositories/dynamoRepo.ts`):** Route cache `PK = ALTS#<LIVE#from#to#YYYY-MM-DD#livetrue>, SK = LATEST` uses 10-minute logical `expiresAtEpochSeconds = 600s`, monotonic `fetchedAt`, single-flight coalescing per process, and `PK = ALTS_CLAIM#<journeyId#from#to#date>, SK = STATE` enforcing a 60s per-journey refresh cooldown and 30s lease recovery for abandoned claims.
   - **Midnight & Quota Cap:** `primaryDate` resolves to the IST calendar date of `earliestFeasibleDepartureAt`. API/Telegram lookups cap live calls to `maxUpstreamRequests = 1` by default (optional `2` only when the 12h search horizon crosses into `D+1` and `D` yielded zero feasible trains; otherwise returns `partialCoverage: true`, `unsearchedDates: [D+1]`). Reserve floor (`150`) + `requireSynced: true` protect live RailRadar budget before every HTTP attempt.
