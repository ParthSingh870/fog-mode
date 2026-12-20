import type { RiskEvaluation } from '../../shared/types';
import { describeError, type HistoryPage, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';
import type { PublicJourneyDetailResult, PublicJourneyHistoryResult, PublicRiskHistoryItem } from '../../backend/services/journeyService';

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

function sameEvidenceIdentity(a: RiskEvaluation, b: RiskEvaluation): boolean {
  return a.dataLabel === b.dataLabel &&
    a.sourceUpdatedAtA === b.sourceUpdatedAtA &&
    a.sourceUpdatedAtB === b.sourceUpdatedAtB &&
    a.etaA?.at === b.etaA?.at &&
    a.etdB?.at === b.etdB?.at;
}

function isLegitimateUnknownProjection(
  candidate: RiskEvaluation,
  counterpart?: RiskEvaluation,
): boolean {
  if (candidate.level !== 'UNKNOWN' || !candidate.projectedAt) return false;
  const evalMs = Date.parse(candidate.evaluatedAt);
  const projMs = Date.parse(candidate.projectedAt);
  if (!Number.isFinite(evalMs) || !Number.isFinite(projMs) || projMs < evalMs) return false;
  if (!candidate.reasons.some(r => LEGITIMATE_UNKNOWN_PROJECTION_REASONS.has(r))) return false;
  if (counterpart) {
    if (Date.parse(counterpart.evaluatedAt) !== evalMs || !sameEvidenceIdentity(candidate, counterpart)) {
      return false;
    }
  }
  return true;
}

function sameReasons(a: RiskEvaluation, b: RiskEvaluation): boolean {
  return a.reasons.length === b.reasons.length && a.reasons.every((reason, i) => reason === b.reasons[i]);
}

function sameAssessment(a: RiskEvaluation, b: RiskEvaluation): boolean {
  return Date.parse(a.evaluatedAt) === Date.parse(b.evaluatedAt) &&
    a.level === b.level && a.stale === b.stale &&
    a.missedCertainty === b.missedCertainty && a.transferState === b.transferState &&
    sameEvidenceIdentity(a, b) && sameReasons(a, b);
}

function missedHistoryCompatible(last: PublicRiskHistoryItem, evaluation: RiskEvaluation): boolean {
  if (last.level !== 'MISSED' && evaluation.level !== 'MISSED') return true;
  if (last.level !== 'MISSED' || evaluation.level !== 'MISSED') return false;
  return (last.missedCertainty === 'ESTIMATED' || last.missedCertainty === 'CONFIRMED') &&
    evaluation.missedCertainty === last.missedCertainty;
}

function validNonUnknownProjection(
  read: RiskEvaluation,
  worker: RiskEvaluation,
  last: PublicRiskHistoryItem | undefined,
  lastEval: number,
): boolean {
  // The service preserves the accepted evaluatedAt and source evidence while
  // recomputing a read-time non-UNKNOWN level. A changed history level is only
  // safe on that contract when both endpoint responses prove they are later
  // projections of the same assessment; it is not a general history override.
  if (!last || read.level === 'UNKNOWN' || worker.level === 'UNKNOWN' || last.level === 'MISSED') return false;
  const evalMs = Date.parse(read.evaluatedAt);
  const readProjection = Date.parse(read.projectedAt ?? '');
  const workerProjection = Date.parse(worker.projectedAt ?? '');
  return lastEval === evalMs &&
    Date.parse(worker.evaluatedAt) === evalMs &&
    readProjection > evalMs && workerProjection > evalMs &&
    sameAssessment(read, worker) &&
    missedHistoryCompatible(last, read);
}

function unknownHistoryCompatible(last: PublicRiskHistoryItem | undefined,
  lastEval: number, readEval: number): boolean {
  if (!last || lastEval !== readEval || last.level !== 'MISSED') return true;
  return last.missedCertainty === 'ESTIMATED';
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
  const workerProj = worker && workerEval === newest ? projectionTime(worker) : -Infinity;
  const summaryResult = summary && typeof summary.journey.journeyId === 'string' &&
    typeof summary.currentRisk.explanation.en === 'string' && summary.currentRisk.explanation.en.trim()
    ? { journeyId: summary.journey.journeyId, ...summary.currentRisk }
    : undefined;
  const validSummaryUnknown = !!read && !!worker && !!summaryResult && check.result?.journeyId === summary.journey.journeyId &&
    read.level !== 'UNKNOWN' && workerEval === newest && readEval === newest &&
    isLegitimateUnknownProjection(worker, read) && unknownHistoryCompatible(last, lastEval, readEval);
  // Summary and /risk are independent read-time projections of the same accepted
  // assessment. Their projectedAt values may differ slightly; only the /risk
  // stream normally advances the projection clock. A validated UNKNOWN summary
  // also advances it when it replaces an obsolete positive /risk result.
  const newestProjection = Math.max(priorProj, readProj, validSummaryUnknown ? workerProj : -Infinity);

  if (read && readEval < newest) {
    return { ...check, latestEvaluation: newest, latestProjection: newestProjection, terminal, result: undefined, syncing: true,
      riskError: 'A newer check is available. Waiting for matching train times.' };
  }
  if (read && readEval === newest && readProj < priorProj) {
    return { ...check, latestEvaluation: newest, latestProjection: newestProjection, terminal, result: undefined, syncing: true,
      riskError: 'A newer projection is available. Waiting for matching train times.' };
  }

  // Ordinary matching assessments accept every backend risk level, including
  // UNKNOWN cancellation/departure outcomes and confirmed MISSED. The special
  // UNKNOWN reason allowlist is deliberately not part of this path.
  const exactMatch = read && worker && sameAssessment(read, worker) &&
    (!last || lastEval !== readEval ||
      (last.level === read.level && missedHistoryCompatible(last, read)) ||
      validNonUnknownProjection(read, worker, last, lastEval));

  // A read-time UNKNOWN may override a disagreeing earlier positive assessment
  // only when it carries the backend's explicit projection reason and its
  // accepted evidence identity is unchanged. If both endpoints are UNKNOWN but
  // disagree semantically, fail closed rather than treating one as an override.
  const validProjectedUnknown = !!read &&
    isLegitimateUnknownProjection(read, worker) &&
    (!worker || worker.level !== 'UNKNOWN' || sameAssessment(read, worker)) &&
    unknownHistoryCompatible(last, lastEval, readEval);

  const aligned = Boolean(exactMatch || (worker && validProjectedUnknown) || validSummaryUnknown);
  const standaloneProjectedUnknown = !worker && validProjectedUnknown;
  const syncing = !!(worker && read && !aligned) ||
    (!worker && !!read && !!last && lastEval === readEval && last.level !== read.level && !standaloneProjectedUnknown);
  return {
    ...check,
    result: validSummaryUnknown ? summaryResult : syncing ? undefined : check.result,
    latestEvaluation: newest,
    latestProjection: newestProjection,
    terminal,
    confirmed: aligned ? summary?.lifecycle.confirmedLevel : undefined,
    syncing,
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
