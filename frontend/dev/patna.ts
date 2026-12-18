import type { TrainSnapshot } from '../../shared/types';
import { reconstruct, type StationFixture } from '../src/replay/stations';

// Fictional services, intermediate stops and clock. No provider observations.
export function patnaFixture(): StationFixture {
  const startDate = '2026-02-08';
  const at = (time: string) => startDate + 'T' + time + ':00+05:30';
  const trainA = { trainNumber: 'SIM-A7', startDate };
  const trainB = { trainNumber: 'SIM-B8', startDate };
  const interchangeStation = 'PNBE';
  const cutoff = at('09:33');
  const updates = [
    ['A','08:40','08:50'], ['B','08:48','08:50'], ['A','08:41','08:57'],
    ['B','08:58','09:02'], ['A','08:43','09:07'], ['B','09:03','09:12'],
    ['A','08:47','09:17'], ['B','09:04','09:22'], ['A','08:54','09:26'],
    ['B','09:05','09:29'],
  ] as const;
  const observations = updates.map<TrainSnapshot>(([leg, scheduled, actual], index) => ({
    ...(leg === 'A' ? trainA : trainB), label: 'SIMULATED', source: 'simulated',
    fetchedAt: at(actual), sourceUpdatedAt: at(actual),
    calls: [{ stationCode: 'SIM' + index, scheduledDeparture: at(scheduled),
      departure: { at: at(actual), provenance: 'observed' } },
    leg === 'A' ? { stationCode: interchangeStation, scheduledArrival: at('09:00') } :
      { stationCode: interchangeStation, scheduledDeparture: at('09:52') }],
  }));
  observations.push({ ...trainA, label: 'SIMULATED', source: 'simulated', fetchedAt: cutoff,
    sourceUpdatedAt: cutoff, calls: [{ stationCode: interchangeStation, scheduledArrival: at('09:00'),
      arrival: { at: cutoff, provenance: 'observed' } }] });
  return { id: 'patna', title: 'Patna Junction · Two delayed trains', label: 'SIMULATED',
    trainA, trainB, interchangeStation, observations, cutoff, ticks: [],
    outcome: { arrival: { at: at('09:33'), provenance: 'observed' },
      departure: { at: at('10:06'), provenance: 'observed' } } };
}

export function patnaScenario() {
  const fixture = patnaFixture();
  return { ...reconstruct(fixture), ending: {
    arrival: fixture.outcome!.arrival.at, departure: fixture.outcome!.departure.at,
  } };
}
