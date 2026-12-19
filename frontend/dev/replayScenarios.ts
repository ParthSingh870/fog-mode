import { createDemoScenarioFrames } from '../../backend/workers/demoScenario';
import { patnaScenario } from './patna';
import type { TrainSnapshot } from '../../shared/types';
import type { Scenario } from '../src/replay/engine';

// Node-only fixture adapter. The browser-safe replay engine accepts plain scenario data.
const date = '2026-12-17';
const at = (hm: string) => date + 'T' + hm + ':00+05:30';
const trainA = { trainNumber: '99201', startDate: date };
const trainB = { trainNumber: '99202', startDate: date };

export function simulatedScenarios(): Scenario[] {
  const existing = createDemoScenarioFrames();
  function frame(name: string) {
    const match = existing.find(item => item.name === name);
    if (!match) throw new Error('Missing Phase 4 demo frame: ' + name);
    return match.snapshots;
  }
  const baseline = frame('SAFE_BASELINE');

  function prediction(leg: 'A' | 'B', received: string, estimate: string): TrainSnapshot {
    const train = leg === 'A' ? trainA : trainB;
    const key = train.trainNumber + '#' + date;
    const template = baseline[key]!;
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
    // A separate sparse-feed branch. Do not import subsequent fresh updates from the lifecycle.
    scenario('profiles', 'Same connection, different transfer needs', [
      ...Object.values(frame('WATCH_FIRST_FRESH')), ...Object.values(frame('WATCH_CACHED_IGNORED')),
    ]),
    scenario('stale', 'Railway updates stop', [first, second], ['16:45', '16:46']),
    scenario('infeasible', 'Changing transfer window', existing.flatMap(item => Object.values(item.snapshots))),
    patnaScenario(),
  ];
}
