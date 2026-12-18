# Fog Mode backtesting — SIMULATED

**Does a passenger get an actionable warning before the evidence window closes?**
This offline experiment separates the risk evaluator from the policy that chooses
when to notify. It measures neither railway prediction accuracy nor delivery.
**Historical validation is pending.**

## What the current run shows

Eight cases × five profiles = **40 runs**. Independent endings support scoring
35 runs: 19 feasible and 16 infeasible. The five stale-feed runs lack endings.
Each strategy sees the same 120 evaluation instants across runs.

| Decision strategy | Missed / 16 infeasible | Warned / 19 feasible | Warned / 12 with ≥10 min spare | All decisions / 40 runs | Mean decisions per run |
|---|---:|---:|---:|---:|---:|
| A only, immediate | 4 | 12 | 8 | 29 | 0.725 |
| Both trains, raw margin, immediate | 3 | 11 | 6 | 35 | 0.875 |
| Fog Mode, immediate | 2 | 13 | 8 | 39 | 0.975 |
| Fog Mode, Phase 4 policy | 4 | 11 | 6 | 50 | 1.250 |

**The evaluator and the policy answer different questions.** Immediate Fog Mode
warned on 14 of 16 infeasible runs. The policy warned on 12, while reducing
feasible runs warned from 13 to 11. This did **not** reduce overall volume:
39 decisions became 50. The policy generated 37 actionable decisions (11 at
previously notified severities), eight WATCH advisories and five outage notices.
Immediate Fog Mode generated 36 actionable decisions and three recoveries.
Repeat counts are a subset, not extra messages. Repetition alone is not proof
that a reminder was useless.

### Where the four misses came from

- **No actionable detection:** in `profiles`, Family and Senior stayed below the
  warning threshold. At the cutoff the predicted gap was 54 minutes, but the
  held-out gap was 29. This is not a confirmation failure.
- **Detection without an actionable decision:** `profiles` / Extra mobility
  at 16:53 and `twin-late` / Luggage at 16:30 lacked a second qualifying fresh
  confirmation by cutoff. Another poll is not necessarily another observation.
- **Delay, not a miss:** `infeasible` / Luggage reached actionable risk at
  16:59 and the policy acted at 17:01. Waiting can filter transient estimates,
  but it consumes time. The matched twins show why acting immediately can also
  warn a passenger whose connection later proves feasible.

On the **10 infeasible runs warned by all four** strategies, mean first-decision
lead before A arrived was 31.2, 30.0, 30.5 and 29.1 minutes respectively, in
table order. The policy's mean detection-to-decision delay was 1.54 minutes
across 24 runs with a decision, not all 30 detections. A missing decision
never counts as zero delay. See the [full report](../frontend/backtest/results.md)
for departure leads, individual cases and the separate acknowledgment experiment.

## Experiment design

The [case definitions](../frontend/dev/backtest/cases.ts) reuse six replay
scenarios and add two counterfactual twins. Patna is a separate demonstration,
not a ninth benchmark case. The twins have identical visible predictions and
different endings. All times below are IST on 17 December 2026 and fictional.

| Case | Inclusive decision cutoff | Held-out A arrival | Held-out B departure |
|---|---:|---:|---:|
| both-delayed | 16:35 | 17:06 | 17:55 |
| first-delayed | 16:35 | 17:14 | 17:31 |
| recovery | 16:40 | 17:14 | 18:15 |
| profiles | 17:05 | 16:50 | 17:19 |
| stale | 16:46 | — | — |
| infeasible | 17:10 | 16:50 | 17:13 |
| twin-late | 16:30 | 17:10 | 17:31 |
| twin-on-time | 16:30 | 16:56 | 17:33 |

1. Run Standard (15 minutes), Luggage (25), Family (30), Senior (35) and
   Extra mobility (45) on identical inputs. Custom times are interactive only.
2. [Replay](../frontend/src/replay/engine.ts) processes receipts available by
   each clock instant, batches ties, and tracks A and B independently. Source
   time is distinct from receipt time. Clock ticks can age data; cached copies
   cannot provide a new source confirmation. Include the cutoff itself and
   never extrapolate past it. Some synthetic windows include post-arrival time.
3. Score against separately authored terminal events, **not the final forecast**.
   Final margin = B departure − A arrival − required minutes. Zero or more is
   temporally feasible, not evidence of boarding. No uncertainty buffer is
   applied to the ending. The interactive continuation of a scenario is not
   the benchmark's ground truth.

## Strategies and counting rules

- **A only:** estimated A arrival versus B's timetable. **Raw margin:** same
  shared classifier with B's latest eligible departure. Neither applies Fog
  Mode's uncertainty buffer or stale-data gate.
- **Immediate Fog Mode:** shared evaluation including uncertainty, freshness
  and post-arrival handling. The three [immediate rules](../frontend/dev/backtest/notifications.ts)
  act on entry into AT_RISK, CRITICAL or MISSED and on an increase from the
  last known severity. WATCH resets entry; UNKNOWN holds prior severity.
  SAFE closes an open warning with one recovery. No per-poll reminders.
- **Phase 4:** same Fog Mode assessments, actual [shared policy](../shared/engine/policy.ts)
  and default settings, isolated state per run. WATCH and AT_RISK require
  fresh confirmation; CRITICAL can escalate immediately. The [adapter](../frontend/src/replay/policyTrace.ts)
  deduplicates by notification key and assumes instant dashboard receipt for
  later policy feedback. No acknowledgment in these 40 runs. The separate
  12-receipt lifecycle stress check is not pooled with them.

A miss means no actionable decision by cutoff on an infeasible run, including
abstention. A feasible warning counts once even if later cleared. The ≥10-minute
subset is a hindsight burden measure, not a judgment about what was knowable.
WATCH, outage and recovery decisions do not count as actionable. Lead is the
held-out event time minus first actionable decision on warned infeasible runs;
negative arrival lead means after arrival, not negative walking time.

Risk transitions count changes between warning, clear and UNKNOWN across 80
adjacent pairs, not individual severity changes or messages. UNKNOWN occurred
on 5/120 Fog Mode checks and 0/120 for each baseline. Policy churn instead
counts switches between actionable and recovery decisions, ignoring advisories
and outages. Missing endings exclude outcome and lead measures only; volume,
state, UNKNOWN and eligible delay samples remain included.

## Reproduce and interpret

After [installing both dependency trees](frontend.md), run from the repository
root in PowerShell. Either command regenerates the same two reports. To check
determinism, compare hashes by filename after each command on the same checkout.

```powershell
npm.cmd --prefix frontend run backtest
Get-FileHash frontend/backtest/results.*
npm.cmd run backtest
Get-FileHash frontend/backtest/results.*
```

Inspect [JSON](../frontend/backtest/results.json) for each run's cutoff,
timeline, policy trace, decisions and ending. The [Markdown report](../frontend/backtest/results.md)
is generated; do not hand-edit it. No API, outbox, Telegram, AWS execution
or real passenger receipt is measured. Railway request volume was not measured.

The cases are small, deliberately difficult, correlated and unweighted.
This is not a representative passenger sample or a study of fog's causal effect.
Short cutoffs can prevent confirmation. Historical use requires provider permission,
true availability timestamps, independent observed outcomes and separate reporting.
See [station reconstruction and permissions](replay.md); a final download alone
cannot establish what a passenger could have known earlier.
