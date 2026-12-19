import { buildExplanation, evaluate, type TemplatedExplanation } from '../../../shared/engine';
import {
  PROFILE_MINUTES, type ProfilePreset, type RiskEvaluation, type RiskLevel, type TrainSnapshot,
} from '../../../shared/types';

export type Passenger = { profilePreset: Exclude<ProfilePreset, 'custom'> } |
  { profilePreset: 'custom'; requiredTransferMinutes: number };

type Train = Pick<TrainSnapshot, 'trainNumber' | 'startDate'>;

export interface Scenario {
  id: string;
  title: string;
  label: 'SIMULATED' | 'RECORDED';
  decisionCutoff?: string;
  ending?: { arrival: string; departure: string };
  interchangeStation: string;
  trainA: Train;
  trainB: Train;
  /** Complete per-train snapshots. fetchedAt is the first time the reader could see one. */
  observations: readonly TrainSnapshot[];
  ticks: readonly string[];
}

export interface ReplayClock {
  now(): string;
}

// The shared ReplayFrame requires a policy decision that the risk evaluator does not supply.
export interface AssessmentFrame {
  at: string;
  label: Scenario['label'];
  trainA: TrainSnapshot | null;
  trainB: TrainSnapshot | null;
  requiredTransferMinutes: number;
  fogMode: RiskEvaluation;
  baseline: { level: RiskLevel; availableMinutes: number; marginMinutes: number } | null;
  explanation: TemplatedExplanation;
}

function instant(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !/T.*(Z|[+-]\d\d:\d\d)$/.test(iso)) {
    throw new Error('Replay timestamps need a valid date, time and offset.');
  }
  return ms;
}

function sameTrain(a: Train, b: Train) {
  return a.trainNumber === b.trainNumber && a.startDate === b.startDate;
}

function accept(previous: TrainSnapshot | null, next: TrainSnapshot, received: number, label: Scenario['label']) {
  if (next.label !== label || next.source !== label.toLowerCase()) {
    throw new Error('Expected ' + label + ' snapshots.');
  }
  if (next.sourceUpdatedAt !== undefined && instant(next.sourceUpdatedAt) > received) {
    throw new Error('Future source update in replay snapshot.');
  }
  for (const call of next.calls) {
    for (const point of [call.arrival, call.departure]) {
      if (point && instant(point.at) > received && point.provenance === 'observed') {
        throw new Error('Future observed event in replay snapshot.');
      }
    }
  }
  // A late delivery must not roll back a more recent source update.
  if (previous?.sourceUpdatedAt && next.sourceUpdatedAt &&
      instant(next.sourceUpdatedAt) < instant(previous.sourceUpdatedAt)) return previous;
  return next;
}

function missing(train: Train, at: string, label: Scenario['label']): TrainSnapshot {
  return { trainNumber: train.trainNumber, startDate: train.startDate, calls: [],
    fetchedAt: at, label, source: label === 'RECORDED' ? 'recorded' : 'simulated' };
}

/** Rebuild the visible prefix on every call, including when seeking backwards. */
export function replay(scenario: Scenario, passenger: Passenger, clock: ReplayClock): AssessmentFrame[] {
  const end = Math.min(instant(clock.now()), scenario.decisionCutoff ? instant(scenario.decisionCutoff) : Infinity);
  const requiredTransferMinutes = passenger.profilePreset === 'custom'
    ? passenger.requiredTransferMinutes : PROFILE_MINUTES[passenger.profilePreset];
  if (!Number.isInteger(requiredTransferMinutes) || requiredTransferMinutes < 1 || requiredTransferMinutes > 240) {
    throw new RangeError('Transfer time must be 1–240 whole minutes.');
  }
  const { trainA, trainB, interchangeStation } = scenario;
  if (!['SIMULATED', 'RECORDED'].includes(scenario.label) || sameTrain(trainA, trainB)) {
    throw new Error('Expected two distinct offline train runs.');
  }

  // At equal instants apply all receipts before evaluating once. Input order breaks ties.
  const events = new Map<number, TrainSnapshot[]>();
  events.set(end, []);
  for (const tick of scenario.ticks) {
    const time = instant(tick);
    if (time <= end) events.set(time, []);
  }
  for (const snapshot of scenario.observations) {
    const time = instant(snapshot.fetchedAt);
    if (time > end) continue;
    const batch = events.get(time) ?? [];
    batch.push(snapshot);
    events.set(time, batch);
  }

  let a: TrainSnapshot | null = null;
  let b: TrainSnapshot | null = null;
  const frames: AssessmentFrame[] = [];
  for (const [time, batch] of [...events].sort(([left], [right]) => left - right)) {
    for (const snapshot of batch) {
      if (sameTrain(snapshot, trainA)) a = accept(a, snapshot, time, scenario.label);
      else if (sameTrain(snapshot, trainB)) b = accept(b, snapshot, time, scenario.label);
      else throw new Error('Observation does not belong to this connection.');
    }
    const at = new Date(time).toISOString();
    const fogMode = evaluate({
      trainA: a ?? missing(trainA, at, scenario.label), trainB: b ?? missing(trainB, at, scenario.label),
      interchangeStation, requiredTransferMinutes, now: at, mode: 'live',
    });
    // evaluate calls evaluateNaiveAOnly with the same A estimate and B schedule.
    const { naiveLevel, naiveAvailableMinutes } = fogMode;
    const baseline = naiveLevel === undefined || naiveAvailableMinutes === undefined ? null : {
      level: naiveLevel, availableMinutes: naiveAvailableMinutes,
      marginMinutes: naiveAvailableMinutes - requiredTransferMinutes,
    };
    const explanation = buildExplanation({
      trainANumber: trainA.trainNumber, trainBNumber: trainB.trainNumber,
      interchangeStation, requiredTransferMinutes, evaluation: fogMode,
    });
    frames.push(structuredClone({
      at, label: scenario.label, trainA: a, trainB: b, requiredTransferMinutes,
      fogMode, baseline, explanation,
    }));
  }
  return frames;
}
