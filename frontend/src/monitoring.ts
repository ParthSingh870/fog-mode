import type { RiskEvaluation } from '../../shared/types';
import { describeError, type HistoryPage, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';
import type { PublicJourneyDetailResult, PublicJourneyHistoryResult } from '../../backend/services/journeyService';

export interface Check {
  latestEvaluation?: number;
  latestProjection?: number;
  result?: JourneyRiskResult;
  history?: HistoryPage;
  riskError?: string;
  historyError?: string;
  stalled?: boolean;
  summary?: PublicJourneyDetailResult;
  transitions?: PublicJourneyHistoryResult;
  transitionsError?: string;
  summaryError?: string;
  terminal?: PublicJourneySummary['status'];
  confirmed?: PublicJourneyDetailResult['lifecycle']['confirmedLevel'];
  syncing?: boolean;
}

const LEGITIMATE_UNKNOWN_PROJECTION_REASONS = new Set<string>([
  'STALE_DATA',
  'DEPARTURE_DUE_UNCONFIRMED',
  'EXPIRED_PREDICTION',
]);

function projectionTime(ev: RiskEvaluation): number {
  return Date.parse(ev.projectedAt ?? ev.evaluatedAt);
}

function isLegitimateUnknownProjection(
  read: RiskEvaluation,
  worker?: RiskEvaluation,
): boolean {
  if (read.level !== 'UNKNOWN' || !read.projectedAt) return false;
  const evalMs = Date.parse(read.evaluatedAt);
  const projMs = Date.parse(read.projectedAt);
  if (!Number.isFinite(evalMs) || !Number.isFinite(projMs) || projMs < evalMs) return false;
  if (!read.reasons.some(r => LEGITIMATE_UNKNOWN_PROJECTION_REASONS.has(r))) return false;
  if (worker) {
    if (Date.parse(worker.evaluatedAt) !== evalMs) return false;
    if (read.sourceUpdatedAtA !== worker.sourceUpdatedAtA || read.sourceUpdatedAtB !== worker.sourceUpdatedAtB) {
      return false;
    }
    if (read.etaA && worker.etaA && read.etaA.at !== worker.etaA.at) return false;
    if (read.etdB && worker.etdB && read.etdB.at !== worker.etdB.at) return false;
  }
  return true;
}

// The summary contains the worker's assessment; /risk can be a newer cache read or read-time projection.
// Never splice one evaluation's times or explanation into another.
export function reconcile(
  check: Check,
  previousTime = -Infinity,
  previousProjection = -Infinity,
): Check {
  const { summary, transitions, history } = check;
  const terminal = [summary?.lifecycle.status, history?.status, transitions?.status]
    .find(status => status && status !== 'ACTIVE');
  const worker = summary?.currentRisk.evaluation;
  const read = check.result?.evaluation;
  const last = transitions?.history.at(-1);
  const readEval = read ? Date.parse(read.evaluatedAt) : -Infinity;
  const workerEval = worker ? Date.parse(worker.evaluatedAt) : -Infinity;
  const lastEval = last ? Date.parse(last.evaluatedAt) : -Infinity;
  const newest = Math.max(previousTime, readEval, workerEval, lastEval);
  const priorProj = newest > previousTime ? -Infinity : previousProjection;
  const readProj = read && readEval === newest ? projectionTime(read) : -Infinity;
  // Summary and /risk are independent read-time projections of the same accepted
  // assessment. Their projectedAt values may differ slightly; only the /risk
  // stream needs monotonic protection because it supplies the passenger-facing result.
  const newestProjection = Math.max(priorProj, readProj);

  if (read && readEval < newest) {
    return { ...check, latestEvaluation: newest, latestProjection: newestProjection, terminal, result: undefined, syncing: true,
      riskError: 'A newer check is available. Waiting for matching train times.' };
  }
  if (read && readEval === newest && readProj < priorProj) {
    return { ...check, latestEvaluation: newest, latestProjection: newestProjection, terminal, result: undefined, syncing: true,
      riskError: 'A newer projection is available. Waiting for matching train times.' };
  }

  const exactMatch = read && worker && readEval === workerEval &&
    read.level === worker.level && read.stale === worker.stale &&
    read.etaA?.at === worker.etaA?.at && read.etdB?.at === worker.etdB?.at &&
    read.sourceUpdatedAtA === worker.sourceUpdatedAtA && read.sourceUpdatedAtB === worker.sourceUpdatedAtB &&
    (!last || lastEval !== readEval || last.level === read.level);

  const validProjectedUnknown = !!read &&
    isLegitimateUnknownProjection(read, worker) &&
    (!last || lastEval !== readEval || last.level === 'UNKNOWN' ||
      (last.level !== 'MISSED' && readEval === lastEval));

  const aligned = Boolean(exactMatch || (worker && validProjectedUnknown));
  const standaloneProjectedUnknown = !worker && validProjectedUnknown;
  return {
    ...check,
    latestEvaluation: newest,
    latestProjection: newestProjection,
    terminal,
    confirmed: aligned ? summary?.lifecycle.confirmedLevel : undefined,
    syncing: !!(worker && read && !aligned) ||
      (!worker && !!read && !!last && lastEval === readEval && last.level !== read.level && !standaloneProjectedUnknown),
  };
}

export async function readRecords(api: ReturnType<typeof journeyApi>, j: PublicJourneySummary, signal: AbortSignal) {
  const check: Check = {};
  await Promise.all([
    api.history(j, signal).then(page => { check.history = page; },
      error => { check.historyError = describeError(error); }),
    api.transitions(j, signal).then(page => { check.transitions = page; },
      error => { check.transitionsError = describeError(error); }),
  ]);
  return check;
}

export function monitorJourney(api: ReturnType<typeof journeyApi>, journey: PublicJourneySummary,
  continuous: boolean, publish: (check: Check) => void,
  interval = journey.dataMode === 'SIMULATED' ? 4_000 : 60_000,
  previousTime = -Infinity, previousProjection = -Infinity) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function load() {
    const check: Check = {};
    await Promise.all([
      continuous && api.stalled(signal).then(value => { check.stalled = value; }, () => {}),
      api.risk(journey, signal).then(result => { check.result = result; },
        error => { check.riskError = describeError(error); }),
      continuous && api.summary(journey, signal).then(summary => { check.summary = summary; },
        error => { check.summaryError = describeError(error); }),
      continuous && readRecords(api, journey, signal).then(records => Object.assign(check, records)),
    ]);
    if (signal.aborted) return;
    const snapshot = reconcile(check, previousTime, previousProjection);
    previousTime = snapshot.latestEvaluation ?? previousTime;
    previousProjection = snapshot.latestProjection ?? previousProjection;
    publish(snapshot);
    // Only a server lifecycle transition closes a monitored journey.
    if (!signal.aborted && continuous && !snapshot.terminal)
      timer = setTimeout(load, interval);
  }
  void load();
  return () => { controller.abort(); clearTimeout(timer); };
}
