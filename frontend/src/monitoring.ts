import { describeError, type HistoryPage, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';
import type { PublicJourneyDetailResult, PublicJourneyHistoryResult } from '../../backend/services/journeyService';

export interface Check {
  latestEvaluation?: number;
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

// The summary contains the worker's assessment; /risk can be a newer cache read.
// Never splice one evaluation's times or explanation into another.
export function reconcile(check: Check, previousTime = -Infinity): Check {
  const { summary, transitions, history } = check;
  const terminal = [summary?.lifecycle.status, history?.status, transitions?.status]
    .find(status => status && status !== 'ACTIVE');
  const worker = summary?.currentRisk.evaluation;
  const read = check.result?.evaluation;
  const last = transitions?.history.at(-1);
  const newest = Math.max(previousTime, read ? Date.parse(read.evaluatedAt) : -Infinity,
    worker ? Date.parse(worker.evaluatedAt) : -Infinity,
    last ? Date.parse(last.evaluatedAt) : -Infinity);
  if (read && Date.parse(read.evaluatedAt) < newest) {
    return { ...check, latestEvaluation: newest, terminal, result: undefined, syncing: true,
      riskError: 'A newer check is available. Waiting for matching train times.' };
  }
  const aligned = read && worker && Date.parse(read.evaluatedAt) === Date.parse(worker.evaluatedAt) &&
    read.level === worker.level && read.stale === worker.stale &&
    read.etaA?.at === worker.etaA?.at && read.etdB?.at === worker.etdB?.at &&
    read.sourceUpdatedAtA === worker.sourceUpdatedAtA && read.sourceUpdatedAtB === worker.sourceUpdatedAtB &&
    (!last || Date.parse(last.evaluatedAt) !== Date.parse(read.evaluatedAt) || last.level === read.level);
  return { ...check, latestEvaluation: newest, terminal, confirmed: aligned ? summary?.lifecycle.confirmedLevel : undefined,
    syncing: !!worker && !!read && !aligned };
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
  interval = journey.dataMode === 'SIMULATED' ? 4_000 : 60_000, previousTime = -Infinity) {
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
    const snapshot = reconcile(check, previousTime);
    previousTime = snapshot.latestEvaluation ?? previousTime;
    publish(snapshot);
    // Only a server lifecycle transition closes a monitored journey.
    if (!signal.aborted && continuous && !snapshot.terminal)
      timer = setTimeout(load, interval);
  }
  void load();
  return () => { controller.abort(); clearTimeout(timer); };
}
