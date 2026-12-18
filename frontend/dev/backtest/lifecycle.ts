import { replay } from '../../src/replay/engine';
import { simulatedScenarios } from '../replayScenarios';
import { policyTrace } from './notifications';

// The full lifecycle diverges from the scored ending. Never pool it with the benchmark.
export function lifecycle() {
  const scenario = simulatedScenarios().find(s => s.id === 'infeasible')!;
  const frames = replay(scenario, { profilePreset: 'luggage' }, {
    now: () => '2026-12-17T17:17:00+05:30',
  });
  const ackedAt = '2026-12-17T17:04:00+05:30';
  const ack = {
    journeyId: 'simulated-lifecycle', ackedEpisodeId: 'ep_1', ackedLevel: 'CRITICAL' as const,
    ackedAt, updatedAt: ackedAt, ackVersion: 1,
  };
  return {
    label: 'SIMULATED', profile: 'luggage', ack,
    acknowledged: policyTrace(frames, { ack }),
    unacknowledged: policyTrace(frames),
    noReceipt: policyTrace(frames, { receipt: 'none' }),
  };
}
