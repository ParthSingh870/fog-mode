import type { TrainSnapshot } from '../../../shared/types';
import type { Scenario } from '../../src/replay/engine';
import type { Experiment } from './evaluate';

// Fictional minutes relative to 10:00 IST. No data from the benchmark or a provider.
const startDate = '2026-12-18';
export const stamp = (minutes: number) =>
  new Date(Date.parse(startDate + 'T10:00:00+05:30') + minutes * 60_000).toISOString();
const trainA = { trainNumber: '99011', startDate };
const trainB = { trainNumber: '99012', startDate };
const stationCode = 'TEST';
type Update = [received: number, arrival: number, departure: number | null, source?: number];

export function stressScenario(id: string, updates: Update[], ticks: number[] = []): Scenario {
  const observations: TrainSnapshot[] = [];
  for (const [received, a, b, source = received] of updates) {
    const common = { fetchedAt: stamp(received), sourceUpdatedAt: stamp(source),
      label: 'SIMULATED', source: 'simulated' } as const;
    observations.push({ ...trainA, ...common, calls: [{ stationCode, scheduledArrival: stamp(0),
      arrival: { at: stamp(a), provenance: a <= source ? 'observed' : 'predicted' } }] });
    if (b !== null) observations.push({ ...trainB, ...common, calls: [{ stationCode, scheduledDeparture: stamp(30),
      departure: { at: stamp(b), provenance: b <= source ? 'observed' : 'predicted' } }] });
  }
  return { id, title: id, label: 'SIMULATED', interchangeStation: stationCode,
    trainA, trainB, observations, ticks: ticks.map(stamp) };
}

export function stressCases(): Experiment[] {
  function run(id: string, updates: Update[], ticks: number[], cutoff: number, a: number, b: number): Experiment {
    return { scenario: stressScenario(id, updates, ticks), cutoff: stamp(cutoff),
      outcome: { kind: 'SIMULATED', arrival: stamp(a), departure: stamp(b) } };
  }
  return [
    run('short-silence', [[0, 2, 35]], [1], 5, 2, 24),
    run('brief-false-alarm', [[0, 2, 35], [1, 2, 86], [3, 2, 86]], [], 5, 2, 86),
    run('deterioration', [[0, 3, 86], [2, 3, 35], [4, 3, 15]], [], 6, 3, 15),
    run('cached-crossing', [[0, 0, 36], [4, 0, 36, 0]], [6], 8, 0, 21),
    run('late-confirmation', [[0, 0, 32], [6, 0, 31]], [], 7, 0, 20),
    run('post-arrival-reversal', [[0, 0, 32], [2, 0, 85], [5, 0, 85]], [], 6, 0, 85),
    run('feed-loss', [[0, 20, 55]], [5, 16], 18, 22, 40),
    run('missing-leg', [[0, 10, null]], [5], 8, 12, 30),
    run('recovery-relapse', [[0, 0, 16], [1, 0, 88], [3, 0, 88], [5, 0, 17]], [], 6, 0, 18),
    run('reminder-bunching', [[0, 0, 18], [9, 0, 18]], [10], 12, 0, 18),
  ];
}
