# Fog Mode Risk Engine & Phase 4A Alert Policy Algorithm

This document describes the deterministic risk classification (`evaluate()`) and Phase 4A notification policy (`decide()`) used by Fog Mode. Zero LLMs, zero randomness, and zero uncontrolled wall-clock dependencies exist in either decision path.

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
   - `tierBufferMinutes = etaABuffer + etdBBuffer` (`0` observed, `3` predicted, `6` derived; Train A buffer drops to `0` once observed arrived in live mode)
   - `horizonBufferMinutes = clamp(0, 10, 0.05 * minutesUntilEtaA)`
   - `pessimisticMarginMinutes = marginMinutes - (tierBufferMinutes + horizonBufferMinutes)`
4. **Thresholds:**
   - `SAFE`: `pessimisticMargin >= 30`
   - `WATCH`: `10 <= pessimisticMargin < 30`
   - `AT_RISK`: `0 <= pessimisticMargin < 10`
   - `CRITICAL`: `pessimisticMargin < 0`
   - Once Train A arrives (`ARRIVED_PROGRESS_UNKNOWN`), live evaluation takes `worst(gapLevel, classifyMargin(timeUntilDeparture - totalBuffer))` and never assumes physical transfer completion unless `transferCompleted === true`.
5. **MISSED_CONFIRMED vs MISSED_ESTIMATED Safety:**
   - **`MISSED_CONFIRMED`:** Train B has `observed` departure AND Train A has `observed` arrival **strictly after** Train B (`etaA > etdB`). Immediately sets `closeStatus = 'RESOLVED_MISSED_CONFIRMED'`.
   - **`MISSED_ESTIMATED`:** Train B has `observed` departure AND Train A has a fresh trustworthy `predicted` or `derived` arrival **strictly after** Train B (`etaA > etdB`), without stale/expired evidence. Uses cautious wording (*"Your connection may have been missed."* / *"Aapki connecting train shayad chhoot gayi hai."*) and keeps the journey `ACTIVE`.
   - Equal observed timestamps (`etaA === etdB`) or observed B departure when A arrived at or before B without transfer confirmation evaluate to `UNKNOWN` (`B_DEPARTED_OUTCOME_UNKNOWN`), never `MISSED_CONFIRMED`.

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
   - `MISSED_ESTIMATED`: notifies **immediately** once per episode, keeps journey `ACTIVE`. If newer fresh evidence later disproves it, emits `ESTIMATED_MISSED_CLEARED` without claiming the passenger boarded.
   - `MISSED_CONFIRMED`: notifies **immediately**, bypasses `ACK` and cooldown, and transitions journey to `RESOLVED_MISSED_CONFIRMED`.
3. **Cooldown, Reminders, Recovery & Episodes:**
   - **Per-level cooldown (`15` min default):** suppresses repeated alerts at the same level near classification boundaries; higher-severity escalations bypass ordinary cooldown.
   - **CRITICAL reminders (`+5` min, `+10` min):** anchored on earliest delivered `CRITICAL` escalation timestamp (`criticalDeliveredAt`), at most 1 per tick and `maxCriticalRemindersPerEpisode = 2`; suppressed by `ACK`, recovery, or step-down.
   - **Recovery & intermediate step-downs:** all downward transitions require **2 consecutive fresh** evaluations. Intermediate step-downs (`CRITICAL -> AT_RISK/WATCH`, `AT_RISK -> WATCH`) update `confirmedLevel` silently. Confirmed recovery to `SAFE` closes the active episode (`episodeActive = false`) and sends `'RECOVERY'` **only** if a non-UNKNOWN alert in that episode was delivered on the channel (`SENT`).
   - **New episodes:** deterioration after confirmed recovery opens `ep_2` (`ep_3`, ...), ensuring deterministic notification keys (`ESCALATION:ep_k:LEVEL:seq`, `RECOVERY:ep_k:SAFE`, `REMINDER:ep_k:CRITICAL:n`, etc.) never collide with prior episodes on the same calendar date.
   - **`UNKNOWN` handling:** preserves `confirmedLevel`, clears incomplete pending streaks, never counts as recovery, and gates `UNKNOWN_NOTICE` to active high-risk (`>= WATCH`) or `< 90 min` before interchange (max once per outage window).
4. **Maximum Monitoring Window Deadline:**
   - Unresolved monitoring expires at `max(scheduledDepartureB, min(expectedDepartureB, scheduledDepartureB + 720m)) + 180m` (or `createdAt + 48h` when departure schedule/prediction is unavailable) and closes cleanly as `COMPLETED_OUTCOME_UNKNOWN`.

---

## 3. Transactional Outbox, Sparse GSI1 & ACK Concurrency

- **Atomic Outbox Enqueue:** `commitTickEvaluation()` atomically commits `Journey META`, `RiskHistory`, `TickDedupe`, `SK = ACK` `expectedAckVersion` condition check (`ConditionCheck` in DynamoDB `TransactWriteCommand`), and `NotificationRecord` (`schemaVersion: 2`, `status: 'PENDING'`, `gsi1pk = 'OUTBOX_PENDING'`, `gsi1sk = '<nextAttemptAtUtc>#<createdAtUtc>#<outboxKey>'`) under the journey's active `leaseToken` and `leaseExpiresAt > :commitNowUtc`.
- **Independent Outbox Worker (`backend/services/outboxService.ts`, `backend/workers/outboxWorker.ts`):**
  - Discovers eligible `PENDING` / due `FAILED` / expired `CLAIMED` items using sparse `GSI1` with inclusive boundary `gsi1sk <= '${nowUtcIso}~'`.
  - Transitions claimed items' `gsi1sk` to `claimExpiresAtUtc` so in-flight deliveries never starve waiting pending notifications behind them, and strips `gsi1pk`/`gsi1sk` completely on terminal `SENT`, `SUPPRESSED`, or `PERMANENT_FAILED`.
  - Legacy Phase 3 `NOTIF#` records without `schemaVersion: 2` are strictly ignored by Phase 4A outbox queries and conditional claims.
  - Before delivering (`DashboardSink`), re-checks authoritative journey status, `SK = ACK`, supersession, and closed episodes; retries transient errors with bounded backoff (`15s`, `60s`, `300s`) up to `maxAttempts` (`3`).
- **Channel Scope:** Phase 4A delivers exclusively to `DashboardSink` (`DASH#<notificationKey>`). External Telegram delivery is explicitly deferred to Phase 4B.
