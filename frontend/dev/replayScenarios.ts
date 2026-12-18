import { createDemoScenarioFrames } from '../../backend/workers/demoScenario';
import type { TrainSnapshot } from '../../shared/types';
import type { Scenario } from '../src/replay/engine';

// Node-only fixture adapter. The browser-safe replay engine accepts plain scenario data.
const date = '2026-12-17';
const at = (hm: string) => date + 'T' + hm + ':00+05:30';
const trainA = { trainNumber: '99201', startDate: date };
const trainB = { trainNumber: '99202', startDate: date };

export function simulatedScenarios(): Scenario[] {
  const existing = createDemoScenarioFrames();
  const pair = (index: number) => Object.values(existing[index]!.snapshots);

  function prediction(leg: 'A' | 'B', received: string, estimate: string): TrainSnapshot {
    const train = leg === 'A' ? trainA : trainB;
    const key = train.trainNumber + '#' + date;
    const template = existing[0]!.snapshots[key]!;
    const event = leg === 'A' ? 'arrival' : 'departure';
    return {
      ...template, fetchedAt: at(received), sourceUpdatedAt: at(received),
      calls: [{ ...template.calls[0]!, [event]: { at: at(estimate), provenance: 'predicted' } }],
    };
  }

  function scenario(id: string, title: string, observations: TrainSnapshot[], ticks: string[] = []): Scenario {
    return structuredClone({
      id, title, label: 'SIMULATED', trainA, trainB, interchangeStation: 'PNBE',
      observations, ticks: ticks.map(at),
    });
  }

  const first = prediction('A', '16:30', '16:48');
  const second = prediction('B', '16:30', '17:30');
  const lateA = prediction('A', '16:35', '17:12');
  return [
    scenario('both-delayed', 'Both trains delayed', [
      first, second, prediction('A', '16:35', '17:03'), prediction('B', '16:35', '17:52'),
    ]),
    scenario('first-delayed', 'Only the first train delayed', [first, second, lateA]),
    scenario('recovery', 'Connecting train delay improves the transfer', [
      first, second, lateA, prediction('B', '16:40', '18:20'),
    ]),
    scenario('profiles', 'Same connection, different transfer needs', [...pair(1), ...pair(2)]),
    scenario('stale', 'Railway updates stop', [first, second], ['16:45', '16:46']),
    scenario('infeasible', 'The transfer window closes', existing.flatMap((_, index) => pair(index))),
  ];
}
