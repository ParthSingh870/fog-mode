# M12A · SIMULATED notification timing study

**Decision: revise, not a production rollout.** Test reminder spacing separately. The urgency rule
recovers some warnings but also reacts to transient forecasts. No delivery, historical accuracy,
boarding, provider savings or passenger benefit was measured.

From the repository root, with the usual root and frontend dependencies installed:

```powershell
node --import tsx frontend/dev/backtest/runUrgency.ts
node --import tsx --test frontend/tests/urgency.test.ts
```

The first command prints deterministic JSON (aggregate results and a per-run change audit, UTC).
No application imports this experiment. The [original benchmark](../../backtest/results.md) is separate.

## Why four original cases lack an actionable decision (IST)

- **profiles / family and senior — detection.** Observed A 16:50, predicted B 17:44:
  54 minutes less 30 or 35 required and 3 uncertainty gives +21 or +16. WATCH, not
  actionable. Held-out B 17:19 leaves 29 minutes. No timely correction is visible.
  Confirmation changes cannot fix either case.
- **profiles / extra mobility — confirmation and sparse data.** Same information, but
  54 − 45 − 3 = +6: AT_RISK at 16:53. The 16:55 receipt repeats the 16:53 source;
  17:05 is the cutoff clock tick. Neither confirms. Data is still within the evaluator's
  freshness limit; this is not UNKNOWN. A had already arrived. If all 45 minutes were
  still needed, the buffered start would be 16:56, before the nominal 16:58 poll.
  The experimental decision leads B by 26 minutes but **trails A by 3**. It cannot
  restore a 45-minute transfer. This counts as a warning, not proof of useful intervention.
- **twin-late / luggage — right-censored.** First and only evaluation at 16:30 equals
  the cutoff. A forecast 16:54, B forecast 17:30, requirement 25, buffer 7.2:
  +3.8 buffered margin, but 27.8 minutes until the planning boundary. No evidence
  that waiting five minutes would exhaust it. The identical twin-on-time forecast
  ends feasible. Never use either ending to decide whether to warn.

None was blocked by ACK, cooldown or an outage notice. The other confirmed delays on
infeasible runs are first-delayed / family and senior (+5 min each), infeasible / luggage
(+2) and infeasible / extra mobility (+4). The latter gets actionable AT_RISK in place
of WATCH at 16:53 with the full-transfer variant, not an additional duplicate.

## Paired design

Use the existing [scorer](decisionMetrics.ts), risk frames, immediate comparator and Phase 4
trace. A no-intervention run must match production-policy events, freshness, reasons and
confirmed levels on every original and stress run. Independent state per run, instant
simulated dashboard receipts, no ACK in scored sets. Cutoffs are inclusive; held-out
endings are used only for scoring. No access to the next observation, cutoff or outcome in
the decision rule. Each intervention re-evaluates the **same prior state** with a local
configuration override to the real shared decide function. Only one result commits.
The risk evaluator, shared defaults, ACK checks, cooldowns, UNKNOWN, escalation,
terminal decisions and two-fresh recovery logic are unchanged.

- **Spacing:** when Phase 4 would issue reminder 2, its earliest time becomes
  max(original critical receipt + 10 min, reminder 1 decision + 5 min).
  Five is the existing 10 − 5 offset difference. This is not a new alert or timer:
  reconsider on the next eligible evaluation. A deferred decision may fall outside the
  study. No channel latency model; decision time is not a delivery timestamp.
- **Before only:** on the first fresh pending AT_RISK, allow one confirmation if the
  existing Action Window planning instant B − required − buffer is between now and
  the next nominal adaptive poll inclusive. Require predicted A and predicted B.
  The existing normal-budget high-risk interval is five minutes, not a forecast of
  data availability. This tests a planning opportunity, not a boarding deadline.
- **Urgency:** before-only plus a sensitivity case after observed A, predicted B,
  progress unknown. Test the same interval **if the full transfer were still needed**.
  This deliberately does not assume measured walking progress. It can over-warn,
  and an already elapsed full-transfer start does not qualify. Do not interpret it
  as an observed deadline or a reason to infer a miss. No override on cached, stale,
  missing, derived or scheduled-only evidence. A fresh pair uses Phase 4's source
  identity rule, not necessarily two newly updated legs.
- **Combined:** urgency plus spacing. The shared one-confirmation branch still uses a
  two-confirmation reason string; the experimental trace identifies the intervention
  instead. Before any rollout Parth would need a truthful distinct reason and copy.

Actionable = AT_RISK, CRITICAL or MISSED, including reminders. Miss = infeasible with no
such decision by cutoff. Needless = warned with at least 10 minutes final spare time.
Feasible = final gap ≥ requirement, not boarding. Total includes WATCH, outage and
recovery; repeats count same-level actionable decisions even across episodes. Churn
counts switches between actionable and recovery after dropping other notices. Leads are
mean minutes from first actionable decision to held-out A arrival / B departure among
infeasible runs warned by **all six rows in that table** (not the published four-strategy
matched cohort). Unmatched leads and detection delays with denominators are in JSON.
Missing decisions are not zero-delay samples.

## Original SIMULATED benchmark

8 scenarios × 5 profiles = 40 runs; 16 infeasible, 19 feasible, 5 stale runs without
endings excluded from outcome metrics only. 5 UNKNOWN / 120 checks for every strategy.
12 matched infeasible runs. Counts include repeated passenger profiles, not independent journeys.

| Strategy | Miss /16 | Needless /12 | Warned feasible /19 | Total | Actionable | Repeats | Recovery / churn | Matched A / B min |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Immediate | 2 | 8 | 13 | 39 | 36 | 0 | 3 / 3 | 23.92 / 45.58 |
| Phase 4 | 4 | 6 | 11 | 50 | 37 | 11 | 0 / 0 | 22.58 / 44.25 |
| Spacing | 4 | 6 | 11 | 47 | 34 | 8 | 0 / 0 | 22.58 / 44.25 |
| Before only | 4 | 6 | 11 | 50 | 37 | 11 | 0 / 0 | 22.58 / 44.25 |
| Urgency | 3 | 6 | 11 | 50 | 38 | 11 | 0 / 0 | 22.92 / 44.58 |
| Combined | 3 | 6 | 11 | 47 | 35 | 8 | 0 / 0 | 22.92 / 44.58 |

All 11 Phase 4 repeats are reminders. For infeasible / family, senior and extra mobility,
the 16:59 escalation is followed by reminders at 17:09 and 17:10. Spacing defers the
second beyond cutoff. Mean **unmatched** B lead falls from 44.25 (12) to 43.15 (13)
with the combined rule because the added warning is relatively late. Matched gains
come from one four-minute change, not a general speedup.

## Separate SIMULATED challenge set

[Ten fictional paths](urgencyCases.ts) × five profiles (15/25/30/35/45 minutes) = 50 runs,
33 infeasible, 17 feasible, no exclusions. 25 UNKNOWN / 190 checks; 25 matched infeasible.
Designed mechanism checks, not a random or blinded validation set. Never pool with the original.

| Strategy | Miss /33 | Needless /10 | Warned feasible /17 | Total | Actionable | Repeats | Recovery / churn | Matched A / B min |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Immediate | 4 | 8 | 10 | 58 | 45 | 5 | 13 / 18 | 3.00 / 20.84 |
| Phase 4 | 8 | 6 | 8 | 79 | 57 | 24 | 11 / 16 | 2.68 / 20.52 |
| Spacing | 8 | 6 | 8 | 75 | 53 | 20 | 11 / 16 | 2.68 / 20.52 |
| Before only | 7 | 7 | 9 | 83 | 60 | 24 | 12 / 17 | 2.76 / 20.60 |
| Urgency | 6 | 8 | 10 | 86 | 62 | 24 | 13 / 18 | 3.00 / 20.84 |
| Combined | 6 | 8 | 10 | 82 | 58 | 20 | 13 / 18 | 3.00 / 20.84 |

- Short silence / luggage and cached crossing / family gain warnings at the **first fresh**
  assessment. Cached crossing / luggage does not qualify until a cached read, so still
  misses. Feed loss / luggage and four infeasible missing-leg runs also remain unwarned.
- Brief false alarm and post-arrival reversal / luggage add two needless warnings and
  two later recoveries. Rapid deterioration / luggage advances by two minutes and
  late confirmation / luggage by six. The false alarm shares its first forecast with
  short silence: acting on one also acts on the other.
- Phase 4 has 19 reminders, combined 15. Five other repeats in each are **new episodes**
  after genuine two-fresh SAFE transitions followed by renewed risk. All strategies have
  five relapse runs. Recovery indicates improvement in assessed risk, not final success.
  Phase 4 and combined issue 10 outage notices each versus zero for immediate.
- [Unscored tests](../../tests/urgency.test.ts) cover ACK, missing receipt, recovery,
  cooldown, later reminder eligibility and estimated → confirmed miss after departure.
  Post-departure terminal notices are not credited as advance warnings.

**For Parth:** shadow-test the spacing guard in the existing second-reminder branch only;
keep the original receipt anchor, do not advance reminder state on deferral, recheck ACK
and episode eligibility each tick. Validate delayed/failed deliveries and long outages
before adoption. Do not deploy the urgency override based on this set. Validate passenger
progress assumptions and the cost of temporary false alarms on independent traces first.
No observed next-fresh distribution, delivery latency or user utility is available here.
