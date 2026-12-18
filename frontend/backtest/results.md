# SIMULATED · Fog Mode connection backtest

**Synthetic stress cases, not real-world accuracy or proof of boarding.**

8 scenarios × 5 profiles = 40 runs. 19 feasible, 16 infeasible. Excluded from outcome metrics: 5 runs (1 scenario: stale).

| Method | Missed / infeasible | Ever warned / feasible | Warning at cutoff / feasible | Mean first lead, min (n) | State changes / pairs | UNKNOWN / checks |
|---|---:|---:|---:|---:|---:|---:|
| First train only | 4/16 | 12/19 | 12/19 | 48.17 (12) | 8/80 | 0/120 |
| Both, raw margin | 3/16 | 11/19 | 5/19 | 43.69 (13) | 17/80 | 0/120 |
| Fog Mode | 2/16 | 13/19 | 7/19 | 45.29 (14) | 20/80 | 5/120 |

Phase 4 alert policy exists but was **not evaluated**. Notification count and alert churn are unavailable. These are risk levels, not delivery decisions.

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
- Feasible means final departure minus final arrival ≥ required transfer time. It does not establish boarding. Missing endings exclude a run from feasibility, warnings and lead, not from state or UNKNOWN counts.
- All methods flag AT_RISK, CRITICAL, MISSED. SAFE and WATCH are non-warning; UNKNOWN is separate. First-train uses A estimate vs B timetable. Raw margin uses A and B updates in the same shared classifier. Both omit uncertainty and stale-data gates. Fog Mode uses the shared evaluator, including freshness, uncertainty and post-arrival rules.
- Missed: infeasible runs without any warning, including abstentions. Unnecessary in hindsight: feasible runs with any warning, once per run even if later cleared. The cutoff column shows how many feasible runs still warn at the last check. A warning can be reasonable given earlier evidence.
- Lead: mean minutes from first warning to final B departure among warned infeasible runs only. This is not usable walking time. Different methods can warn on different subsets; compare sample counts.
- Changes count adjacent switches among warning, non-warning and UNKNOWN within each run, not severity changes inside a group or notifications. UNKNOWN counts individual checks. Longer traces contribute more checks.
- Profiles share observations, and some synthetic paths share prefixes. The twins deliberately have identical forecasts and different endings. These correlated cases demonstrate trade-offs, not a representative sample. One-check runs have no transition opportunities.
