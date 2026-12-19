import { evaluateNaiveAOnly } from '../../../shared/engine';
import { ENGINE_CONFIG } from '../../../shared/engine/config';
import { PROFILE_MINUTES, type RiskLevel } from '../../../shared/types';
import { replay, type AssessmentFrame, type Passenger, type Scenario } from '../../src/replay/engine';
import { compareDecisions, warningLevels } from './notifications';
import { decisionMetrics } from './decisionMetrics';

export interface Experiment {
  scenario: Scenario;
  cutoff: string;
  outcome: { kind: Scenario['label']; arrival: string; departure: string } | null;
}

/** Predefined comparison assumption — not an empirically calibrated railway buffer. */
export const FIXED_BUFFER_MINUTES = 10;

const methods = ['naive', 'marginOnly', 'fixedBuffer10', 'fogMode'] as const;
type Method = typeof methods[number];
const presets: Passenger[] = (Object.keys(PROFILE_MINUTES) as (keyof typeof PROFILE_MINUTES)[])
  .map(profilePreset => ({ profilePreset }));

/**
 * Both-train fixed 10-minute buffer baseline reusing Fog Mode's exact data-validity,
 * freshness, MISSED and overdue-departure gates so only fixed vs dynamic buffering differs.
 */
export function classifyFixedBuffer10(frame: AssessmentFrame): RiskLevel {
  const { etaA, etdB, level, transferState, timeUntilDepartureMinutes } = frame.fogMode;
  if (level === 'UNKNOWN' || level === 'MISSED') return level;
  if (!etaA || !etdB) return 'UNKNOWN';
  const rawGapMinutes = (Date.parse(etdB.at) - Date.parse(etaA.at)) / 60_000;
  const bufferedMargin = rawGapMinutes - frame.requiredTransferMinutes - FIXED_BUFFER_MINUTES;
  const { safeMin, watchMin, atRiskMin } = ENGINE_CONFIG.thresholdsMinutes;
  const bufferLevel: RiskLevel =
    bufferedMargin >= safeMin ? 'SAFE'
      : bufferedMargin >= watchMin ? 'WATCH'
        : bufferedMargin >= atRiskMin ? 'AT_RISK'
          : 'CRITICAL';
  if (transferState === 'ARRIVED_PROGRESS_UNKNOWN' &&
      timeUntilDepartureMinutes !== undefined && timeUntilDepartureMinutes < 0 &&
      etdB.provenance !== 'observed' &&
      (bufferLevel === 'SAFE' || bufferLevel === 'WATCH')) {
    return 'UNKNOWN';
  }
  return bufferLevel;
}

function assess(frame: AssessmentFrame) {
  const { etaA, etdB, level } = frame.fogMode;
  // Reuse the shared raw-margin classifier, substituting B's as-of departure
  // for the timetable. No buffers, freshness gate or delivery logic here.
  const marginOnly = etaA && etdB ? evaluateNaiveAOnly({
    etaAMs: Date.parse(etaA.at), scheduledDepartureBMinsOrIso: etdB.at,
    requiredTransferMinutes: frame.requiredTransferMinutes,
  }).naiveLevel : undefined;
  return {
    at: frame.at, naive: frame.baseline?.level ?? 'UNKNOWN',
    marginOnly: marginOnly ?? 'UNKNOWN',
    fixedBuffer10: classifyFixedBuffer10(frame),
    fogMode: level,
  } satisfies { at: string } & Record<Method, RiskLevel>;
}

function state(level: RiskLevel) {
  if (level === 'UNKNOWN') return 'unknown';
  return warningLevels.includes(level) ? 'warning' : 'clear';
}

function score({ scenario, cutoff, outcome }: Experiment, passenger: Passenger) {
  const frames = replay(scenario, passenger, { now: () => cutoff });
  const timeline = frames.map(assess);
  const decisions = compareDecisions(frames, timeline);
  const required = frames[0]!.requiredTransferMinutes;
  // Only the scorer sees the held-out ending. Never select a replay cutoff from it.
  let feasible: boolean | null = null;
  if (outcome) {
    const arrival = Date.parse(outcome.arrival);
    const departure = Date.parse(outcome.departure);
    if (outcome.kind !== scenario.label || ![outcome.arrival, outcome.departure].every(t =>
      /T.*(Z|[+-]\d\d:\d\d)$/.test(t) && Number.isFinite(Date.parse(t))) ||
      departure <= Date.parse(cutoff)) throw new Error('Invalid ending or cutoff: ' + scenario.id);
    if (frames.some(({ fogMode: ev }) => ev.etdB?.provenance === 'observed' ||
        (ev.etaA?.provenance === 'observed' && Date.parse(ev.etaA.at) !== arrival))) {
      throw new Error('Ending contradicts observed events: ' + scenario.id);
    }
    feasible = departure - arrival >= required * 60_000;
  }
  return { scenario: scenario.id, passenger, required, cutoff, outcome, feasible, timeline, ...decisions };
}

function summarize(rows: ReturnType<typeof score>[], method: Method) {
  let missed = 0, unnecessary = 0, stillWarningFeasible = 0, transitions = 0, unknown = 0;
  const leads: number[] = [];
  for (const { timeline, feasible, outcome } of rows) {
    const states = timeline.map(frame => state(frame[method]));
    unknown += states.filter(s => s === 'unknown').length;
    transitions += states.filter((s, i) => i > 0 && s !== states[i - 1]).length;
    if (feasible === null || !outcome) continue;
    const first = timeline[states.indexOf('warning')];
    if (feasible) {
      if (first) unnecessary++;
      if (states.at(-1) === 'warning') stillWarningFeasible++;
    } else if (!first) missed++;
    else leads.push((Date.parse(outcome.departure) - Date.parse(first.at)) / 60_000);
  }
  return {
    method, missed, unnecessary, stillWarningFeasible, transitions, unknown,
    leadSamples: leads.length,
    meanLeadMinutes: leads.length ? leads.reduce((sum, value) => sum + value, 0) / leads.length : null,
  };
}

export function backtest(experiments: Experiment[], passengers: Passenger[] = presets) {
  const label = experiments[0]?.scenario.label;
  if (!label || !passengers.length || experiments.some(item => item.scenario.label !== label))
    throw new Error('Expected a non-empty benchmark with one data mode');
  const rows = experiments.flatMap(item => passengers.map(p => score(item, p)));
  const frames = rows.reduce((sum, row) => sum + row.timeline.length, 0);
  return {
    label, warningLevels, evaluated: rows.filter(row => row.feasible !== null).length,
    scenarios: experiments.length, profiles: passengers.length, combinations: rows.length,
    excludedScenarios: experiments.filter(item => !item.outcome).map(item => item.scenario.id),
    excluded: rows.filter(row => row.feasible === null).length,
    feasible: rows.filter(row => row.feasible === true).length,
    infeasible: rows.filter(row => row.feasible === false).length,
    framesPerMethod: frames, adjacentPairs: frames - rows.length,
    policy: { available: true, evaluated: true, receiptAssumption: 'instant simulated dashboard',
      actualDeliveries: null, ...decisionMetrics(rows) },
    metrics: methods.map(method => summarize(rows, method)), rows,
  };
}
