# Fog Mode — Evaluation Methodology

Fog Mode strictly separates **three distinct categories of evaluation evidence** so that synthetic stress tests, observed arrival/departure ground truth, and assumption-based retrospective reconstructions are never conflated or misrepresented as live predictive accuracy.

---

## Important Data Restriction (Unresolved Provider Permission)

> [!CAUTION]
> **Historical RailRadar publication terms are not confirmed.** Private historical campaign fixtures remain gitignored under `backend/samples/private/`. Per project policy, **no raw upstream JSON, individual journey records, timestamps, private fixture identifiers, or derived historical aggregate counts/rates are published in public documentation** unless explicit provider permission is obtained. Section B and Section C below document the **methodology and guardrails only**.

---

## A. Synthetic Evaluation (`SIMULATED`)

All public comparative benchmarks use deterministic, self-contained synthetic scenarios (`SIMULATED`) with explicit decision cutoffs and separately authored held-out endings (`frontend/dev/backtest/` + `backtest/`).

### 1. Primary 40-Run Comparative Benchmark (`frontend/backtest/results.md`, `docs/backtesting.md`)
- **Design:** `8` synthetic scenarios (`both-delayed`, `first-delayed`, `recovery`, `profiles`, `stale`, `infeasible`, `twin-late`, `twin-on-time`) × `5` passenger presets (`15`, `25`, `30`, `35`, `45` min) = **`40` simulated runs** (`120` evaluation checks per strategy).
- **Counterfactual Twins:** `twin-late` and `twin-on-time` share identical visible predictions up to the `16:30` cutoff and diverge only in their held-out outcomes, explicitly demonstrating why an early warning on an eventual feasible connection can be rational under prior uncertainty.
- **Outcome Scoring Subset:** `35` runs have terminal endings (`19` feasible, `16` infeasible); the `5` `stale` runs lack endings and are excluded from outcome/lead metrics while remaining included in decision-volume and `UNKNOWN` counts.
- **Four Strategies Compared on Identical Inputs:**
  1. `First train only immediate` (`naive`: A estimate vs. B scheduled departure, `0` buffer, no stale gate)
  2. `Both, raw margin immediate` (`marginOnly`: A estimate vs. B latest departure, `0` buffer, no stale gate)
  3. `Fog Mode immediate` (`fogMode`: full evaluator with tier/horizon buffers & stale gate, immediate comparator rules)
  4. `Fog Mode, Phase 4 policy` (`policy`: full `evaluate()` + stateful `decide()`, isolated state per run, instant dashboard receipt, `ack: undefined`)
- **Trade-Offs Observed (Committed `SIMULATED` Benchmark):**
  - `Fog Mode immediate` missed **`2/16`** infeasible runs and warned **`13/19`** feasible runs (`8/12` with `>= 10` min final spare time), generating `39` total decisions (`36` actionable).
  - `Phase 4 policy` reduced feasible warnings to **`11/19`** (`6/12` needless `>= 10` min spare) and added `1.54` min mean detection-to-decision delay (`n = 24` runs), while increasing missed infeasible runs to **`4/16`** (due to `profiles` `family`/`senior` staying `WATCH`, plus `profiles/extra_mobility` and `twin-late/luggage` lacking a second fresh confirmation before cutoff) and raising total decisions to **`50`** (`37` actionable including `11` unacknowledged reminders, `8` `WATCH`, `5` `UNKNOWN_NOTICE`).
  - *(Note on B6.1 Compatibility: After the B6.1 policy fixes, all existing `frontend/tests/backtest.test.ts`, `policy-backtest.test.ts`, and `urgency.test.ts` checks passed in standalone verification; see `frontend/backtest/results.md` and `docs/backtesting.md` for full case-level breakdowns.)*

### 2. Separate 50-Run Challenge / Timing Study (`frontend/dev/backtest/urgency.md`)
- **Design:** `10` synthetic stress cases (`urgencyCases.ts`) × `5` presets = **`50` runs** (`33` infeasible, `17` feasible, `0` excluded, `190` checks), kept strictly separate from the `40`-run benchmark.
- **Purpose:** Evaluates experimental policy interventions (reminder spacing `max(+10m, rem1 + 5m)` and Action-Window 1-poll urgency overrides) against baseline `Phase 4` and `Immediate`.
- **Adverse Finding & Decision:** The experimental urgency override recovered some narrow-window misses (`8/33 -> 6/33` in the study) but increased needless warnings on transient false-alarm runs (`6/10 -> 8/10`) and feasible warnings (`8/17 -> 10/17`), resulting in an explicit **`revise, not a production rollout`** engineering recommendation.

### 3. Reproducing Public Benchmarks Locally
```powershell
npm --prefix frontend run backtest
```
or from the repository root:
```cmd
npm run backtest
```
Both commands execute `frontend/dev/backtest/run.ts` identically and output `frontend/backtest/results.json` and `frontend/backtest/results.md` in strict `SIMULATED` mode (rejecting `RECORDED` data in public generators).

---

## B. Observed Historical Transfer Feasibility (`RECORDED` Ground Truth)

`frontend/dev/backtest/historical-cli.ts` + `collector.ts` + `historical.ts` provide an offline validator and ground-truth feasibility scorer for authorized local datasets (writing strictly outside public/repo paths).

### Validation & Acceptance Guardrails
- **Manifest & Integrity Checks:** Verifies schema version (`1`), strict `pairKey` alignment, `COMPLETE` status, `trainAValid` / `trainBValid` / `replayReady` flags, duplicate JSON-member rejection (preventing silent key overwrites), path-traversal / symlink / junction blocking (`lstatSync` + `realpathSync.native`), and non-cancelled/non-terminated interchange stops.
- **Chronological & Calendar Consistency:** Validates every timestamp with explicit offset/UTC, verifies `istDay(scheduled) === interchangeDate`, enforces `observed >= startDate` and `observed <= manifest.updatedAt`, checks monotonic station progression, and asserts exact `observedGapSeconds` match against the manifest.

### Feasibility Scoring & Denominators
- **Exact Definition:** `gapMs = Date.parse(B.observedDeparture) - Date.parse(A.observedArrival)`. A profile case is `feasible` iff `gapMs >= requiredTransferMinutes * 60_000` (exact equality is counted as feasible; no uncertainty buffer is subtracted from ground truth).
- **Denominators & Correlation:**
  - Reported transfer feasibility divides by `acceptedPairs` per profile (reporting `N/A` on `0` denominator).
  - Running `P` profiles across `N` accepted connection dates yields `N × P` **profile-date cases**, **never** `N × P` independent train journeys—dates along the same corridor are correlated, and profiles reuse the exact same railway run.
  - Observed temporal feasibility measures physical schedule overlap only; it does **not** prove a passenger successfully boarded.

---

## C. Assumption-Based Historical Reconstruction (`--reconstruct`, Private Sensitivity Only)

Because completed historical downloads lack archived live forecasts, the optional `--reconstruct` mode implements a strictly caveated **as-of constant-delay sensitivity model**—not a historical accuracy claim.

### 1. Window, Cutoff & Zero-Lookahead Isolation
- **Fixed Window:** Anchored on `anchor = min(scheduledArrival_A, scheduledDeparture_B)`: starts at `anchor - 60 min`, evaluates every `5` minutes and at each eligible upstream observed halt up to an inclusive fixed cutoff at `anchor - 5 min`.
- **Eligibility & Forecast Stripping:** Before normalization (`collector.ts` + `stations.ts`), all downstream stops beyond the interchange, all `predicted*`/`estimated*` fields, and all interchange actuals are stripped. Any pair with an actual interchange event at or before `anchor - 5 min` (`<= end`) or lacking upstream halts inside the window is recorded as a model exclusion rather than moving the cutoff.

### 2. Constant-Delay Projection (`derived`)
- At each observation instant `t`, the latest upstream observed halt (`<= t`) yields `delay = observed - scheduled`.
- Interchange estimates are projected as `derived`: `ETA_A = scheduledArrival_A + delay_A` and `ETD_B = scheduledDeparture_B + max(0, delay_B)` (`B` is never projected earlier than timetable).

### 3. Why `--reconstruct` Cannot Establish Live Predictive Accuracy
1. **No Archived Live Predictions:** RailRadar’s historical `predictedArrival`/`predictedDeparture` timeline is unarchived; `derived` constant-delay is a fallback proxy, not what the provider originally predicted.
2. **Halt-Based Staleness Proxy:** Because `sourceUpdatedAt` is modeled as each upstream station halt timestamp (assuming zero upload lag), inter-station non-stop gaps `> 15` minutes trigger artificial `STALE_DATA -> UNKNOWN` cycles that differ from live `lastUpdatedAt` pings.
3. **Pre-Window Truncation Sensitivity:** Observations before `anchor - 60m` are excluded from the reconstruction window, causing early checks to wait in `MISSING_ARRIVAL_A/B` until the first in-window upstream halt occurs.
4. **No Interactive User ACKs:** `policyTrace` evaluates the benchmark with `ack: undefined` and instant simulated dashboard delivery, generating unacknowledged reminders that would be suppressed in live usage once a passenger taps **"Got it"**.
5. **No Live Budget / Transport Measurement:** Offline runs execute `0` upstream requests and do not measure real RailRadar quota savings, SQS latency, or Telegram delivery reliability.
