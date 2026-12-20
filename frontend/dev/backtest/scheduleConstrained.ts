import type { Experiment } from './evaluate';

export const GR_402_REFERENCE =
  'https://indianrailways.gov.in/railwayboard/uploads/directorate/safety/GR/04.pdf';

export const SCHEDULE_CONSTRAINED_RULE =
  'Uniform pre-specified rule (Indian Railways GR 4.02 — Adherence to advertised time): ' +
  'for every scenario with a held-out outcome and a connecting-train advertised departure at interchangeStation, ' +
  'clamp outcome.departure to max(outcome.departure, scheduledDeparture). ' +
  'Predicted early departures remain untouched as robustness inputs. ' +
  'Early arrivals remain untouched. Observation receipts, cutoffs, and replay timelines are unchanged.';

export interface EarlyDepartureFinding {
  scenarioId: string;
  category: 'actual-outcome' | 'predicted-input' | 'observed-input';
  scheduledDeparture: string;
  timestamp: string;
  earlyByMinutes: number;
  fetchedAt?: string;
}

export interface EarlyArrivalFinding {
  scenarioId: string;
  category: 'actual-outcome' | 'predicted-input' | 'observed-input';
  scheduledArrival: string;
  timestamp: string;
  earlyByMinutes: number;
  fetchedAt?: string;
}

export interface ScheduleAuditReport {
  reference: string;
  actualEarlyDepartures: EarlyDepartureFinding[];
  predictedEarlyDepartures: EarlyDepartureFinding[];
  observedEarlyDepartures: EarlyDepartureFinding[];
  earlyArrivals: EarlyArrivalFinding[];
  missingScheduledDeparture: string[];
}

export interface ScheduleTransformation {
  scenarioId: string;
  scheduledDeparture: string;
  originalDeparture: string;
  correctedDeparture: string;
  deltaMinutes: number;
}

function findScheduled(item: Experiment, trainNumber: string, field: 'scheduledArrival' | 'scheduledDeparture') {
  const target = item.scenario.interchangeStation.trim().toUpperCase();
  for (const obs of item.scenario.observations) {
    if (obs.trainNumber !== trainNumber) continue;
    const call = obs.calls.find(c => c.stationCode.trim().toUpperCase() === target);
    if (call?.[field]) return call[field];
  }
  return undefined;
}

/**
 * Systematically classifies connecting-train early departures (actual, predicted, observed)
 * separately from early incoming-train arrivals, without mutating inputs.
 */
export function auditScheduleAdherence(experiments: Experiment[]): ScheduleAuditReport {
  const actualEarlyDepartures: EarlyDepartureFinding[] = [];
  const predictedEarlyDepartures: EarlyDepartureFinding[] = [];
  const observedEarlyDepartures: EarlyDepartureFinding[] = [];
  const earlyArrivals: EarlyArrivalFinding[] = [];
  const missingScheduledDeparture: string[] = [];

  for (const item of experiments) {
    const s = item.scenario;
    const target = s.interchangeStation.trim().toUpperCase();
    const schedA = findScheduled(item, s.trainA.trainNumber, 'scheduledArrival');
    const schedB = findScheduled(item, s.trainB.trainNumber, 'scheduledDeparture');
    if (!schedB) missingScheduledDeparture.push(s.id);

    if (item.outcome && schedB) {
      const diffB = (Date.parse(item.outcome.departure) - Date.parse(schedB)) / 60_000;
      if (diffB < 0) {
        actualEarlyDepartures.push({
          scenarioId: s.id,
          category: 'actual-outcome',
          scheduledDeparture: schedB,
          timestamp: item.outcome.departure,
          earlyByMinutes: -diffB,
        });
      }
    }
    if (item.outcome && schedA) {
      const diffA = (Date.parse(item.outcome.arrival) - Date.parse(schedA)) / 60_000;
      if (diffA < 0) {
        earlyArrivals.push({
          scenarioId: s.id,
          category: 'actual-outcome',
          scheduledArrival: schedA,
          timestamp: item.outcome.arrival,
          earlyByMinutes: -diffA,
        });
      }
    }

    for (const obs of s.observations) {
      const call = obs.calls.find(c => c.stationCode.trim().toUpperCase() === target);
      if (!call) continue;
      if (obs.trainNumber === s.trainB.trainNumber && schedB && call.departure) {
        const diff = (Date.parse(call.departure.at) - Date.parse(schedB)) / 60_000;
        if (diff < 0) {
          const finding: EarlyDepartureFinding = {
            scenarioId: s.id,
            category: call.departure.provenance === 'observed' ? 'observed-input' : 'predicted-input',
            scheduledDeparture: schedB,
            timestamp: call.departure.at,
            earlyByMinutes: -diff,
            fetchedAt: obs.fetchedAt,
          };
          if (call.departure.provenance === 'observed') observedEarlyDepartures.push(finding);
          else predictedEarlyDepartures.push(finding);
        }
      }
      if (obs.trainNumber === s.trainA.trainNumber && schedA && call.arrival) {
        const diff = (Date.parse(call.arrival.at) - Date.parse(schedA)) / 60_000;
        if (diff < 0) {
          earlyArrivals.push({
            scenarioId: s.id,
            category: call.arrival.provenance === 'observed' ? 'observed-input' : 'predicted-input',
            scheduledArrival: schedA,
            timestamp: call.arrival.at,
            earlyByMinutes: -diff,
            fetchedAt: obs.fetchedAt,
          });
        }
      }
    }
  }

  return {
    reference: GR_402_REFERENCE,
    actualEarlyDepartures,
    predictedEarlyDepartures,
    observedEarlyDepartures,
    earlyArrivals,
    missingScheduledDeparture,
  };
}

/**
 * Pure, non-mutating uniform schedule-constrained sensitivity transform.
 * Never modifies original scenarios, observations, cutoffs, early predictions, or early arrivals.
 */
export function applyScheduleConstraint(experiments: Experiment[]): {
  rule: string;
  reference: string;
  experiments: Experiment[];
  transformations: ScheduleTransformation[];
} {
  const transformations: ScheduleTransformation[] = [];
  const constrained = experiments.map(item => {
    const s = item.scenario;
    const schedB = findScheduled(item, s.trainB.trainNumber, 'scheduledDeparture');
    if (!item.outcome || !schedB) return item;
    const origMs = Date.parse(item.outcome.departure);
    const schedMs = Date.parse(schedB);
    if (origMs >= schedMs) return item;

    const target = s.interchangeStation.trim().toUpperCase();
    const observedDep = s.observations.some(obs =>
      obs.trainNumber === s.trainB.trainNumber &&
      Date.parse(obs.fetchedAt) <= Date.parse(item.cutoff) &&
      obs.calls.some(c => c.stationCode.trim().toUpperCase() === target && c.departure?.provenance === 'observed'),
    );
    if (observedDep) {
      throw new Error('Cannot clamp held-out departure with contradicting observed departure: ' + s.id);
    }

    transformations.push({
      scenarioId: s.id,
      scheduledDeparture: schedB,
      originalDeparture: item.outcome.departure,
      correctedDeparture: schedB,
      deltaMinutes: (schedMs - origMs) / 60_000,
    });
    return {
      ...item,
      outcome: { ...item.outcome, departure: schedB },
    };
  });

  return {
    rule: SCHEDULE_CONSTRAINED_RULE,
    reference: GR_402_REFERENCE,
    experiments: constrained,
    transformations,
  };
}
