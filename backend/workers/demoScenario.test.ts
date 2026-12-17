import { describe, expect, it } from 'vitest';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import {
  EXPECTED_DEMO_SCENARIO_LEVELS,
  createDemoScenarioFrames,
  runDemoScenario,
} from './demoScenario';

describe('demoScenario (Fix 1 shared scenario generator & progression)', () => {
  it('generates causally consistent frames with immutable observed arrival and predicted future departures', () => {
    const frames = createDemoScenarioFrames();
    expect(frames).toHaveLength(4);

    for (const frame of frames) {
      const simMs = Date.parse(frame.simulatedNowIso);
      const snapA = frame.snapshots['99201#2026-12-17']!;
      const snapB = frame.snapshots['99202#2026-12-17']!;

      expect(snapA.label).toBe('SIMULATED');
      expect(snapB.label).toBe('SIMULATED');
      expect(snapA.sourceUpdatedAt).toBe(frame.simulatedNowIso);
      expect(snapB.sourceUpdatedAt).toBe(frame.simulatedNowIso);

      // Observed arrival remains constant at 16:50:00+05:30 and <= simulatedNow
      expect(snapA.calls[0]?.arrival?.provenance).toBe('observed');
      expect(snapA.calls[0]?.arrival?.at).toBe('2026-12-17T16:50:00+05:30');
      expect(Date.parse(snapA.calls[0]!.arrival!.at)).toBeLessThanOrEqual(simMs);

      // Future departures strictly use predicted provenance, never observed
      expect(snapB.calls[0]?.departure?.provenance).toBe('predicted');
      expect(Date.parse(snapB.calls[0]!.departure!.at)).toBeGreaterThan(simMs);
    }
  });

  it('produces SAFE -> WATCH -> AT_RISK -> CRITICAL and persists truthful RiskHistory records', async () => {
    const repos = createInMemoryRepos();
    const res = await runDemoScenario(repos);

    expect(res.steps.map((s) => s.level)).toEqual(EXPECTED_DEMO_SCENARIO_LEVELS);
    expect(res.steps.every((s) => s.label === 'SIMULATED')).toBe(true);
    expect(res.persistedHistoryCount).toBe(4);
    expect(res.persistedLevels).toEqual(EXPECTED_DEMO_SCENARIO_LEVELS);

    const lastFrameEpoch = Math.floor(Date.parse('2026-12-17T17:10:00+05:30') / 1000) + 60;
    const history = await repos.risks.listByJourney(res.journeyId, 10, lastFrameEpoch);
    // All 4 persisted RiskHistory records must report delivered=false and notified=false in Phase 3.2
    for (const h of history) {
      expect(h.delivered).toBe(false);
      expect(h.notified).toBe(false);
    }
    expect(history[0]?.alertDecision).toBe('NONE'); // SAFE
    expect(history[1]?.notificationIntentStatus).toBe('PERSISTED_CLAIMED'); // WATCH
    expect(history[2]?.notificationIntentStatus).toBe('PERSISTED_CLAIMED'); // AT_RISK
    expect(history[3]?.notificationIntentStatus).toBe('PERSISTED_CLAIMED'); // CRITICAL
  });
});
