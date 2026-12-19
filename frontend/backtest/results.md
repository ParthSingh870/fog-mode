# SIMULATED · Fog Mode connection backtest

**Synthetic stress cases, not real-world accuracy or proof of boarding.**

8 scenarios × 5 profiles = 40 runs. 19 feasible, 16 infeasible. Excluded from outcome metrics: 5 runs (1 scenario: stale).

| Method | Missed / infeasible | Ever warned / feasible | Warning at cutoff / feasible | Mean first lead, min (n) | State changes / pairs | UNKNOWN / checks |
|---|---:|---:|---:|---:|---:|---:|
| First train only | 4/16 | 12/19 | 12/19 | 48.17 (12) | 8/80 | 0/120 |
| Both, raw margin | 3/16 | 11/19 | 5/19 | 43.69 (13) | 17/80 | 0/120 |
| Fog Mode | 2/16 | 13/19 | 7/19 | 45.29 (14) | 20/80 | 5/120 |

## SIMULATED notification decisions — no actual delivery

Phase 4 versus immediate Fog Mode: actionable decisions +1 (2.8%); all decisions +11 (28.2%). Lower volume alone is not evidence of better outcomes.

| Strategy | All | Actionable | Repeat | WATCH | Outage | Recovery | Churn | No actionable / infeasible | Actionable / feasible | All decisions on feasible runs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| First train only immediate | 29 | 29 | 0 | 0 | 0 | 0 | 0 | 4/16 | 12/19 | 14 |
| Both, raw margin immediate | 35 | 31 | 0 | 0 | 0 | 4 | 4 | 3/16 | 11/19 | 16 |
| Fog Mode immediate | 39 | 36 | 0 | 0 | 0 | 3 | 3 | 2/16 | 13/19 | 18 |
| Phase 4 policy | 50 | 37 | 11 | 8 | 5 | 0 | 0 | 4/16 | 11/19 | 17 |

### Warning burden

35 runs scored against endings; 5 excluded. Needless in hindsight means at least one actionable warning with ≥10 minutes of final spare time. This is a subset of feasible warned runs. All decisions per journey includes non-warning notices and all 40 runs. Railway request volume was not measured.

| Strategy | Needless / ≥10 min spare | All decisions / journey |
|---|---:|---:|
| First train only immediate | 8/12 | 0.725 |
| Both, raw margin immediate | 6/12 | 0.875 |
| Fog Mode immediate | 8/12 | 0.975 |
| Phase 4 policy | 6/12 | 1.250 |

### Timing in minutes · mean (sample count)

| Strategy | Runs detecting risk | Delay to decision | A arrival lead | B departure lead | Matched A lead | Matched B lead |
|---|---:|---:|---:|---:|---:|---:|
| First train only immediate | 26/40 | 0.00 (26) | 25.50 (12) | 48.17 (12) | 31.20 (10) | 52.60 (10) |
| Both, raw margin immediate | 26/40 | 0.00 (26) | 21.46 (13) | 43.69 (13) | 30.00 (10) | 51.40 (10) |
| Fog Mode immediate | 30/40 | 0.00 (30) | 23.14 (14) | 45.29 (14) | 30.50 (10) | 51.90 (10) |
| Phase 4 policy | 30/40 | 1.54 (24) | 22.58 (12) | 44.25 (12) | 29.10 (10) | 50.50 (10) |

### Infeasible cases with missing or delayed Phase 4 action (IST)

- first-delayed / family: detected 16:30, decision 16:35 (+5 min)
- first-delayed / senior: detected 16:30, decision 16:35 (+5 min)
- profiles / family: no risk detection
- profiles / senior: no risk detection
- profiles / extra_mobility: detected 16:53, no actionable decision by cutoff
- infeasible / luggage: detected 16:59, decision 17:01 (+2 min)
- infeasible / extra_mobility: detected 16:53, decision 16:57 (+4 min)
- twin-late / luggage: detected 16:30, no actionable decision by cutoff

### Decision methodology

- All four use the same frames and existing risk thresholds. Immediate comparators notify on entry into AT_RISK or higher and on a strict increase from the last known severity. WATCH resets entry; UNKNOWN holds prior severity. One recovery on SAFE after an open warning. No periodic repeats or standalone advisories in the comparators.
- Phase 4 calls the shared decide function with default settings and fresh state per run. WATCH and AT_RISK confirmation require 2 and 2 fresh checks respectively. CRITICAL can be immediate. Decisions are deduplicated by key, not by displayed risk. No ACK in the benchmark.
- All counts include every run unless qualified. Actionable means an AT_RISK, CRITICAL or MISSED warning decision, including reminders, not a WATCH, outage or recovery. Repeat counts each actionable decision at a severity already notified in that run. Churn counts switches between actionable and recovery decisions after omitting advisories/outages. Recovery includes corrections of estimated misses.
- Delay starts at the first actionable risk detection for that strategy and ends at its first actionable decision. Runs without a decision are omitted, never treated as zero delay. Leads are held-out event time minus first actionable decision on warned infeasible runs; negative A lead means after arrival. Matched leads use only infeasible runs warned by all four. Misses and feasible warnings count runs, not messages.
- Assume instant simulated dashboard receipt after each unique decision for subsequent episode feedback, including the earliest critical escalation anchor. This is not a measured delivery. No outbox, Telegram, network, scheduler or persistence. Short windows can end before confirmation. An infeasible run with no actionable decision need not be a policy error.

### Separate SIMULATED lifecycle stress check · luggage, 16:50–17:17 IST

Same 12 receipts, outside the benchmark. ACK applies to episode 1 CRITICAL at 17:04 only. No-receipt also has no ACK.

- acknowledged: 16:57 ESCALATION WATCH → 17:01 ESCALATION AT_RISK → 17:03 ESCALATION CRITICAL → 17:13 RECOVERY SAFE → 17:17 ESCALATION WATCH
- unacknowledged: 16:57 ESCALATION WATCH → 17:01 ESCALATION AT_RISK → 17:03 ESCALATION CRITICAL → 17:09 REMINDER CRITICAL → 17:13 RECOVERY SAFE → 17:17 ESCALATION WATCH
- noReceipt: 16:57 ESCALATION WATCH → 17:01 ESCALATION AT_RISK → 17:03 ESCALATION CRITICAL → 17:17 ESCALATION WATCH


## Infeasible runs without a Fog Mode risk warning

- profiles / family (30 min): WATCH → WATCH → WATCH
- profiles / senior (35 min): WATCH → WATCH → WATCH

The profiles branch receives the 16:53 estimate again at 16:55 (cached). At the 17:05 cutoff it is 12 minutes old, within the 15-minute freshness limit. The predicted 17:44 departure gives a 54-minute gap from 16:50. After the 3-minute buffer, family and senior have 21 and 16 minutes of margin. Both are WATCH, not warnings by this definition. The separate held-out 17:19 departure leaves only 29 minutes.

The infeasible branch ends at 17:10, before the held-out 17:13 departure. The full interactive lifecycle continues on a different path; its later recovery estimates are not observations in this experiment.

## Observation windows and held-out endings

17 December 2026, IST. Each row is repeated for every profile. Times below are simulated.

| Scenario | First check | Inclusive cutoff | Checks per profile | Final arrival | Final departure |
|---|---:|---:|---:|---:|---:|
| both-delayed | 16:30 | 16:35 | 2 | 17:06 | 17:55 |
| first-delayed | 16:30 | 16:35 | 2 | 17:14 | 17:31 |
| recovery | 16:30 | 16:40 | 3 | 17:14 | 18:15 |
| profiles | 16:53 | 17:05 | 3 | 16:50 | 17:19 |
| stale | 16:30 | 16:46 | 3 | — | — |
| infeasible | 16:50 | 17:10 | 9 | 16:50 | 17:13 |
| twin-late | 16:30 | 16:30 | 1 | 17:10 | 17:31 |
| twin-on-time | 16:30 | 16:30 | 1 | 16:56 | 17:33 |

## Method and limitations

- From the frontend directory run `npm.cmd run backtest`. [JSON](./results.json) contains the inputs to scoring, per-check levels and unrounded aggregates. Scenario definitions: [cases](../dev/backtest/cases.ts) and [replay inputs](../dev/replayScenarios.ts).
- Profiles: normal (15 min), luggage (25 min), family (30 min), senior (35 min), extra_mobility (45 min). No profile weighting or tuning.
- Each method sees the same replay prefix at each distinct receipt, clock tick and fixed cutoff. Simultaneous receipts are batched. No extrapolation beyond cutoff. Ending times are authored separately and used only for scoring. A final forecast is never an outcome.
- Feasible means final departure minus final arrival ≥ required transfer time. It does not establish boarding. Missing endings exclude a run from outcome and lead metrics, not from decision volume, delay, state or UNKNOWN counts.
- All methods flag AT_RISK, CRITICAL, MISSED. SAFE and WATCH are non-warning; UNKNOWN is separate. First-train uses A estimate vs B timetable. Raw margin uses A and B updates in the same shared classifier. Both omit uncertainty and stale-data gates. Fog Mode uses the shared evaluator, including freshness, uncertainty and post-arrival rules.
- Missed: infeasible runs without any warning, including abstentions. Unnecessary in hindsight: feasible runs with any warning, once per run even if later cleared. The cutoff column shows how many feasible runs still warn at the last check. A warning can be reasonable given earlier evidence.
- Lead: mean minutes from first warning to final B departure among warned infeasible runs only. This is not usable walking time. Different methods can warn on different subsets; compare sample counts.
- Changes count adjacent switches among warning, non-warning and UNKNOWN within each run, not severity changes inside a group or notifications. UNKNOWN counts individual checks. Longer traces contribute more checks.
- Profiles share observations, and some synthetic paths share prefixes. The twins deliberately have identical forecasts and different endings. These correlated cases demonstrate trade-offs, not a representative sample. One-check runs have no transition opportunities.
