import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE_MINUTES, type TrainSnapshot } from '../../../shared/types';
import { loadCampaign, localPath, type Pair } from './collector';
import { backtest, type Experiment } from './evaluate';
import { category, strategies } from './notifications';
import { stationExperiment } from './stations';

const minute = 60000;
const iso = (ms: number) => new Date(ms).toISOString();
type Profile = keyof typeof PROFILE_MINUTES;
const all = Object.keys(PROFILE_MINUTES) as Profile[];
const unavailable = 'Final snapshots do not establish historical release, receipt or forecast times. No actual warning, lead, UNKNOWN, notification or delivery performance is available.';
const model = 'RECONSTRUCTED ONLY: assume the final schedule was known and each upstream observed event was published and received instantly. Use paired scheduled/observed stops only, from 60 to 5 minutes before the earlier scheduled interchange event, with five-minute ticks. No final forecasts or interchange observations enter decisions. Conditional on both legs having usable evidence and both actual events after cutoff. Instant simulated dashboard receipt; no ACK.';
const scope = 'One collection campaign, not a network sample. Dates may be correlated; profiles reuse each pair. Feasibility is not boarding. Zero provider requests offline does not measure production savings.';

// This optional sensitivity experiment never imports the collector clock as feed freshness.
export function modelPair(pair: Pair): Experiment | string {
  const { a, b, station } = pair;
  const anchor = Math.min(Date.parse(a.scheduled), Date.parse(b.scheduled));
  const start = anchor - 60 * minute;
  const end = anchor - 5 * minute;
  // Eligibility check only; never move the window to suit an observed ending.
  if (Math.min(Date.parse(a.observed), Date.parse(b.observed)) <= end) return 'event_by_fixed_cutoff';
  const observations: TrainSnapshot[] = [];
  const train = (leg: Pair['a']) => ({ trainNumber: leg.trainNumber, startDate: leg.startDate });
  for (const leg of [a, b]) {
    const before = observations.length;
    for (const stop of leg.upstream) {
      for (const event of ['arrival', 'departure'] as const) {
        const point = stop[event];
        const schedule = event === 'arrival' ? stop.scheduledArrival : stop.scheduledDeparture;
        if (point?.provenance !== 'observed' || !schedule) continue;
        const ms = Date.parse(point.at);
        if (ms < start || ms > end) continue;
        observations.push({ ...train(leg), label: 'RECORDED', source: 'recorded',
          sourceUpdatedAt: iso(ms), fetchedAt: iso(ms), calls: [
            { stationCode: stop.stationCode, [event]: point,
              [event === 'arrival' ? 'scheduledArrival' : 'scheduledDeparture']: schedule },
            { stationCode: station, [leg === a ? 'scheduledArrival' : 'scheduledDeparture']: leg.scheduled },
          ] });
      }
    }
    if (observations.length === before) return 'no_paired_upstream_event_in_window';
  }
  return stationExperiment({ id: String(pair.id), title: 'Assumed instant availability', label: 'RECORDED',
    trainA: train(a), trainB: train(b), interchangeStation: station, observations, cutoff: iso(end),
    ticks: Array.from({ length: 12 }, (_, i) => iso(start + i * 5 * minute)),
    outcome: { arrival: { at: a.observed, provenance: 'observed' },
      departure: { at: b.observed, provenance: 'observed' } } });
}

function compare(experiments: Experiment[], profiles: Profile[]) {
  if (!experiments.length) return null;
  const r = backtest(experiments, profiles.map(profilePreset => ({ profilePreset })));
  return { pairs: r.scenarios, cases: r.combinations, feasible: r.feasible, infeasible: r.infeasible,
    checksPerMethod: r.framesPerMethod, risk: r.metrics, decisions: r.policy.metrics,
    firstActionable: r.rows.map(row => ({ pair: row.scenario, profile: row.passenger.profilePreset,
      cutoff: row.cutoff, times: Object.fromEntries(strategies.map(s =>
        [s, row.decisions[s].find(e => category(e) === 'actionable')?.at ?? null])) })) };
}

export function historical(input: string, subset?: string, reconstruct = false) {
  const selected = subset === undefined ? all : subset.split(',');
  const profiles = all.filter(p => selected.includes(p));
  if (!profiles.length || selected.length !== profiles.length) throw new Error('Invalid profile selection');
  const { accepted, excluded } = loadCampaign(input);
  const gaps = accepted.map(p => p.gapMs).sort((a, b) => a - b);
  const n = gaps.length;
  const outcomes = profiles.map(profile => {
    const minutes = PROFILE_MINUTES[profile];
    const feasible = gaps.filter(g => g >= minutes * minute).length;
    return { profile, minutes, feasible, infeasible: n - feasible, rate: n ? feasible / n : null,
      exact: gaps.filter(g => g === minutes * minute).length };
  });
  const cases = n * profiles.length;
  const feasible = outcomes.reduce((sum, p) => sum + p.feasible, 0);
  const experiments: Experiment[] = [];
  const skipped: { id: number; reason: string }[] = [];
  if (reconstruct) for (const pair of accepted) {
    const item = modelPair(pair);
    if (typeof item === 'string') skipped.push({ id: pair.id, reason: item });
    else experiments.push(item);
  }
  const args = '--profiles ' + profiles.join(',') + (reconstruct ? ' --reconstruct' : '');
  return {
    schemaVersion: 1, dataLabel: 'RECORDED', evidence: 'PRIVATE • OBSERVED OUTCOMES', scope,
    methodology: 'B observed departure minus A observed arrival >= required transfer time. Equality is feasible. Each selected profile uses all accepted pairs. Exclusion IDs are one-based positions in sorted manifest keys.',
    reproduction: 'node --import tsx frontend/dev/backtest/historical-cli.ts --input "<collector-directory>" --output "<new-private-directory>" ' + args,
    providerRequests: 0, totalPairs: n + excluded.length, acceptedPairs: n, excludedPairs: excluded.length, excluded,
    uniqueTrainPairs: new Set(accepted.map(p => p.a.trainNumber + '/' + p.b.trainNumber)).size,
    legsWithFinalSourceTimestamp: accepted.flatMap(p => [p.a,p.b]).filter(l => l.sourceKnown).length,
    retrievalTimes: null, actualAvailabilityTimes: null,
    clockNotes: 'Final source timestamps describe snapshots, not individual events. Manifest edit times are not original retrieval or release times.',
    gapSeconds: { sorted: gaps.map(g => g / 1000), min: n ? gaps[0]! / 1000 : null,
      median: n ? (gaps[Math.floor((n - 1) / 2)]! + gaps[Math.floor(n / 2)]!) / 2000 : null,
      max: n ? gaps[n - 1]! / 1000 : null },
    cases, feasible, infeasible: cases - feasible, exact: outcomes.reduce((s, o) => s + o.exact, 0), outcomes,
    archivedForecastMetrics: null, unavailable,
    reconstruction: reconstruct ? { assumptions: model, skipped, comparison: compare(experiments, profiles) } : null,
  };
}

export function privateMarkdown(r: ReturnType<typeof historical>) {
  const g = r.gapSeconds;
  const lines = ['# PRIVATE · RECORDED · Observed outcomes only', '', 'Do not publish without permission.', '',
    r.acceptedPairs + ' accepted / ' + r.totalPairs + ' manifest entries; ' + r.excludedPairs + ' excluded. Unique train pairs: ' + r.uniqueTrainPairs + '.',
    '', r.methodology, '', r.clockNotes, '',
    'Observed B departure minus A arrival, seconds (min / median / max): ' + [g.min,g.median,g.max].map(x => x ?? 'N/A').join(' / '),
    r.cases + ' profile cases: ' + r.feasible + ' feasible, ' + r.infeasible + ' infeasible, ' + r.exact + ' exactly equal (included as feasible).',
    '', '| Profile | Minutes | Feasible | Infeasible | Exact | Feasible rate |', '|---|---:|---:|---:|---:|---:|',
    ...r.outcomes.map(p => '| ' + [p.profile,p.minutes,p.feasible,p.infeasible,p.exact,
      p.rate === null ? 'N/A' : (100 * p.rate).toFixed(1) + '%'].join(' | ') + ' |'),
    '', r.scope, '', r.unavailable, '', 'Exclusions by one-based sorted manifest position:', '',
    ...r.excluded.map(x => '- ' + x.id + ': ' + x.reason)];
  if (!r.excluded.length) lines.push('None.');
  const m = r.reconstruction;
  if (m) {
    lines.push('', '## Assumption-based comparison — not historical forecasts', '', m.assumptions,
      ...m.skipped.map(x => '- Model exclusion ' + x.id + ': ' + x.reason));
    const c = m.comparison;
    if (!c) lines.push('No eligible pairs. Comparison unavailable.');
    else lines.push('', c.pairs + ' pairs; ' + c.cases + ' profile cases. Lead = mean minutes before A arrival on warned infeasible cases (n).',
      '', '| Strategy | Missed / infeasible | Warned / ≥10 min spare | Decisions per case | Repeats | UNKNOWN / checks | Lead (n) |',
      '|---|---:|---:|---:|---:|---:|---:|',
      ...c.decisions.map(d => '| ' + [d.strategy, d.missed + '/' + c.infeasible, d.needlessWarned + '/' + d.ampleRuns,
        d.decisionsPerJourney.toFixed(3), d.repeated,
        c.risk.find(x => x.method === (d.strategy === 'policy' ? 'fogMode' : d.strategy))!.unknown + '/' + c.checksPerMethod,
        (d.arrival.minutes?.toFixed(2) ?? 'N/A') + ' (' + d.arrival.n + ')'].join(' | ') + ' |'),
      '', 'Zero denominator = unavailable. First decision times (UTC), matched leads and counts are in the private JSON.');
  }
  return [...lines, '', 'Reproduce from repository root (replace paths):', '', '    ' + r.reproduction, ''].join('\n');
}

export function writeHistorical(input: string, output: string, subset?: string, reconstruct = false) {
  const repo = localPath(fileURLToPath(new URL('../../../', import.meta.url)));
  const root = localPath(input);
  if (output.split(/[\\/]/).includes('..') || !/^[a-zA-Z0-9_-]+$/.test(path.basename(output)))
    throw new Error('Invalid output name');
  const parent = localPath(path.dirname(output));
  const destination = path.join(parent, path.basename(output));
  const inside = (base: string) => {
    const rel = path.relative(base, destination);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  };
  if (inside(repo) || inside(root) || destination.split(path.sep).some(s => /^(frontend|public|dist|assets)$/i.test(s)))
    throw new Error('Private output must be outside the project and input');
  const r = historical(root, subset, reconstruct);
  // Exclusive creation: never follow/overwrite an existing file, directory or link.
  mkdirSync(destination, { mode: 0o700 });
  writeFileSync(path.join(destination, 'results.private.json'), JSON.stringify(r, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(destination, 'results.private.md'), privateMarkdown(r), { flag: 'wx', mode: 0o600 });
  return r;
}
