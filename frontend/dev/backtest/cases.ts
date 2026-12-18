import type { Scenario } from '../../src/replay/engine';
import { simulatedScenarios } from '../replayScenarios';
import type { Experiment } from './evaluate';

const at = (hm: string) => '2026-12-17T' + hm + ':00+05:30';

// Authored terminal events, not estimates extracted from the last replay frame.
// They are kept out of the scenario (and the browser's scenario bundle).
function experiment(scenario: Scenario, cutoff: string, final?: [string, string]): Experiment {
  return {
    scenario, cutoff: at(cutoff),
    outcome: final ? { kind: 'SIMULATED', arrival: at(final[0]), departure: at(final[1]) } : null,
  };
}

export function cases(): Experiment[] {
  const scenarios = simulatedScenarios();
  function get(id: string) {
    const scenario = scenarios.find(s => s.id === id);
    if (!scenario) throw new Error('Missing simulation: ' + id);
    return scenario;
  }

  // Matched counterfactuals: same visible predictions, two possible endings.
  const base = get('first-delayed');
  function twin(id: string): Scenario {
    const observations = structuredClone(base.observations.filter(s => s.fetchedAt === at('16:30')));
    const incoming = observations.find(s => s.trainNumber === base.trainA.trainNumber)!;
    incoming.calls[0]!.arrival = { provenance: 'predicted', at: at('16:54') };
    return { ...base, id, title: 'Identical forecasts, different endings', observations };
  }

  return [
    experiment(get('both-delayed'), '16:35', ['17:06', '17:55']),
    experiment(get('first-delayed'), '16:35', ['17:14', '17:31']),
    experiment(get('recovery'), '16:40', ['17:14', '18:15']),
    experiment(get('profiles'), '17:05', ['16:50', '17:19']),
    experiment(get('stale'), '16:46'), // No independent terminal events.
    experiment(get('infeasible'), '17:10', ['16:50', '17:13']),
    experiment(twin('twin-late'), '16:30', ['17:10', '17:31']),
    experiment(twin('twin-on-time'), '16:30', ['16:56', '17:33']),
  ];
}
