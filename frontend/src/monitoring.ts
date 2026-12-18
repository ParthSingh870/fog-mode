import { describeError, type HistoryPage, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';

export interface Check {
  result?: JourneyRiskResult;
  history?: HistoryPage;
  riskError?: string;
  historyError?: string;
  stalled?: boolean;
}

// The API supplies no client interval. Read the cache once a minute after completion.
export function monitorJourney(api: ReturnType<typeof journeyApi>, journey: PublicJourneySummary,
  continuous: boolean, publish: (check: Check) => void, interval = 60_000) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function load() {
    const check: Check = {};
    await Promise.all([
      continuous && api.stalled(signal).then(value => { check.stalled = value; }, () => {}),
      api.risk(journey, signal).then(result => { check.result = result; },
        error => { check.riskError = describeError(error); }),
      continuous && api.history(journey, signal).then(history => { check.history = history; },
        error => { check.historyError = describeError(error); }),
    ]);
    if (signal.aborted) return;
    publish(check);
    // Only a server lifecycle transition closes a monitored journey.
    if (continuous && (!check.history || check.history.status === 'ACTIVE'))
      timer = setTimeout(load, interval);
  }
  void load();
  return () => { controller.abort(); clearTimeout(timer); };
}
