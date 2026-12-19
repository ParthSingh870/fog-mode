import type { TrainSnapshot, TimePoint } from '../../../shared/types';
import type { Scenario } from './engine';

// Each receipt contains only its own route prefix and the known interchange schedule.
export interface StationFixture extends Pick<Scenario, 'id' | 'title' | 'label' | 'trainA' | 'trainB' |
  'interchangeStation' | 'observations' | 'ticks'> {
  cutoff: string;
  outcome: { arrival: TimePoint; departure: TimePoint } | null;
}

function validDate(date: string) {
  const ms = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}
function ms(value: string) {
  if (typeof value !== 'string' || !validDate(value.slice(0, 10)) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error('Invalid station timestamp');
  return Date.parse(value);
}

function project(snapshot: TrainSnapshot, station: string, incoming: boolean): TrainSnapshot {
  const receipt = ms(snapshot.fetchedAt);
  const source = snapshot.sourceUpdatedAt === undefined ? receipt : ms(snapshot.sourceUpdatedAt);
  if (source > receipt) throw new Error('Future railway source');
  const target = snapshot.calls.find(c => c.stationCode === station);
  let latest = -Infinity;
  let delay: number | undefined;
  let passed = false;
  for (const call of snapshot.calls) {
    if (!call.stationCode?.trim()) throw new Error('Missing station code');
    if (call.stationCode === station) {
      if (passed) throw new Error('Ambiguous interchange');
      passed = true;
    }
    for (const event of ['arrival', 'departure'] as const) {
      const point = call[event];
      const schedule = event === 'arrival' ? call.scheduledArrival : call.scheduledDeparture;
      if (schedule !== undefined) ms(schedule);
      if (!point) continue;
      if (!['scheduled','derived','observed','predicted'].includes(point.provenance))
        throw new Error('Invalid provenance');
      const observed = ms(point.at);
      if (point.provenance !== 'observed') continue;
      if (observed > source) throw new Error('Future observed event');
      if (!passed && schedule && observed >= latest) {
        latest = observed;
        delay = observed - ms(schedule);
      }
    }
  }
  if (!target) return { ...snapshot, calls: [] };
  const event = incoming ? 'arrival' : 'departure';
  const schedule = incoming ? target.scheduledArrival : target.scheduledDeparture;
  const direct = target[event];
  const point: TimePoint | undefined = direct?.provenance === 'observed' ? direct :
    !schedule || delay === undefined ? undefined : {
      at: new Date(ms(schedule) + (incoming ? delay : Math.max(0, delay))).toISOString(),
      provenance: 'derived',
    };
  return { ...snapshot, calls: [{ stationCode: station, scheduledArrival: target.scheduledArrival,
    scheduledDeparture: target.scheduledDeparture, cancelled: target.cancelled, terminated: target.terminated,
    [event]: point }] };
}

export function reconstruct(f: StationFixture): Scenario {
  const { trainA, trainB, label, interchangeStation, cutoff, outcome } = f;
  const end = ms(cutoff);
  const same = (a: Scenario['trainA'], b: Scenario['trainA']) =>
    a.trainNumber === b.trainNumber && a.startDate === b.startDate;
  if (!['RECORDED','SIMULATED'].includes(label) || !interchangeStation?.trim() || same(trainA, trainB) ||
      [trainA, trainB].some(t => !t.trainNumber?.trim() || !validDate(t.startDate)))
    throw new Error('Invalid station fixture');
  if (outcome !== null && (outcome?.arrival?.provenance !== 'observed' || outcome.departure?.provenance !== 'observed' ||
      ms(outcome.arrival.at) < end || ms(outcome.departure.at) <= end))
    throw new Error('Expected independent observed outcome after decision window');
  const observations: TrainSnapshot[] = [];
  for (const snapshot of f.observations) {
    if (ms(snapshot.fetchedAt) > end) continue;
    const incoming = same(snapshot, trainA);
    if ((!incoming && !same(snapshot, trainB)) || snapshot.label !== label ||
        snapshot.source !== label.toLowerCase()) throw new Error('Train or data mode mismatch');
    const projected = project(snapshot, interchangeStation, incoming);
    const call = projected.calls[0];
    if (call?.departure?.provenance === 'observed' ||
        (call?.arrival?.provenance === 'observed' && (ms(call.arrival.at) !== end ||
          (outcome && ms(outcome.arrival.at) !== end)))) throw new Error('Observation contradicts cutoff or outcome');
    observations.push(projected);
  }
  observations.sort((a, b) => ms(a.fetchedAt) - ms(b.fetchedAt));
  return { id: f.id, title: f.title, label, trainA, trainB, interchangeStation, decisionCutoff: cutoff,
    observations, ticks: [...f.ticks.filter(t => ms(t) <= end), cutoff] };
}
