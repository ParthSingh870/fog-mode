# Fog Mode replay and offline evidence

## SIMULATED · Patna Junction

The [fictional journey](../frontend/dev/patna.ts) uses eleven synthetic train reports. The two initial receipts share one evaluation instant. With luggage, compare 09:17 IST (both critical) with 09:33 (first-train-only critical, Fog Mode watch). These are risk assessments, not necessarily notifications. The shared policy processes each visible assessment using the trains' source timestamps. The alert preview assumes instant simulated dashboard receipt; no external delivery occurs.

The final decision includes the incoming observation at 09:33. The separate outcome step reveals the 10:06 connecting departure. It never calls the policy with the held-out departure. The 33-minute gap minus the selected transfer time is the retrospective margin; zero counts as feasible. No buffer or prediction is used for that comparison. Train times do not establish boarding. Earlier forecasts may be wrong.

## Station input contract

[StationFixture](../frontend/src/replay/stations.ts) accepts one offline mode per experiment: SIMULATED/simulated or RECORDED/recorded. Supply:

- An ID, title, distinct train numbers and origin dates (YYYY-MM-DD), interchange code, explicit decision cutoff and optional clock checks (use an empty ticks array for none).
- A sequence of normalised TrainSnapshot receipts. Each is a self-contained route prefix in stop order, with the interchange schedule known at that receipt. Include fetchedAt (first availability), sourceUpdatedAt when known, and observed station arrival/departure points with corresponding schedules. Use ISO times with explicit offsets. Never backdate a final download or assume it was available when an earlier station event occurred.
- A separate outcome with observed arrival and departure TimePoints, or null if either is missing. End decisions no later than observed A arrival and before B departure. Do not infer a cutoff from the last forecast. Use a pre-departure cutoff for a connection where B departs before A arrives.

Receipts are sorted, simultaneous updates batched and each train reconstructed independently. At each receipt, the latest upstream observed event with a matching schedule supplies the delay. Add that delay to the interchange schedule and label the estimate derived; B cannot be projected earlier than scheduled. Direct observations take precedence. No paired event or no target means no estimate. There is no fallback from missing source freshness to receipt time. Cached and clock-only checks do not add fresh confirmations. A future observed event inside an earlier receipt is rejected. This is constant-delay reconstruction, not recorded live predictions.

The [Node adapter](../frontend/dev/backtest/stations.ts) accepts an already-authorised raw response and real receipt timestamp through recordedSnapshot. It calls the backend normaliser without file or network I/O. Convert a validated fixture with stationExperiment, then pass the experiment array to [backtest](../frontend/dev/backtest/evaluate.ts). Keep the returned recorded results private. A single final snapshot without a receipt history is insufficient to reproduce historical feed freshness or earlier alert decisions. Obtain provider permission before historical execution or publication; no such data is bundled.

## Reproduction

From the repository root: `npm.cmd run backtest --prefix frontend`. The [B1 shim](../backtest/run.ts) imports the existing runner; it needs no second implementation or output directory. The public runner never discovers or reads private files. It scores only the original simulations, not the featured journey. The public Markdown generator rejects recorded runs.

The [report](../frontend/backtest/results.md) distinguishes all feasible warned runs from those with at least ten minutes to spare. Both count each run once. Decision volume includes advisories, reminders and recoveries across all runs. Missing endings exclude outcome and lead metrics, not UNKNOWN or volume. Arrival leads are signed and use warned infeasible cases; matched means use only cases warned by all four strategies. No railway request counts were measured.
