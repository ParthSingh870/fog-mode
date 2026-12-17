import { describe, expect, it } from 'vitest';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import {
  EXPECTED_DEMO_SCENARIO_LEVELS,
  createDemoScenarioFrames,
  runDemoScenario,
} from './demoScenario';

describe('demoScenario (Phase 4A policy, outbox, ACK & episode lifecycle)', () => {
  it('generates causally consistent frames with immutable observed arrival and predicted future departures', () => {
    const frames = createDemoScenarioFrames();
    expect(frames).toHaveLength(12);

    for (const frame of frames) {
      const simMs = Date.parse(frame.simulatedNowIso);
      const snapA = frame.snapshots['99201#2026-12-17']!;
      const snapB = frame.snapshots['99202#2026-12-17']!;

      expect(snapA.label).toBe('SIMULATED');
      expect(snapB.label).toBe('SIMULATED');
      expect(Date.parse(snapA.sourceUpdatedAt!)).toBeLessThanOrEqual(simMs);
      expect(Date.parse(snapB.sourceUpdatedAt!)).toBeLessThanOrEqual(simMs);

      // Observed arrival remains constant at 16:50:00+05:30 and <= simulatedNow
      expect(snapA.calls[0]?.arrival?.provenance).toBe('observed');
      expect(snapA.calls[0]?.arrival?.at).toBe('2026-12-17T16:50:00+05:30');
      expect(Date.parse(snapA.calls[0]!.arrival!.at)).toBeLessThanOrEqual(simMs);

      // Future departures strictly use predicted provenance, never observed
      expect(snapB.calls[0]?.departure?.provenance).toBe('predicted');
      expect(Date.parse(snapB.calls[0]!.departure!.at)).toBeGreaterThan(simMs);
    }
  });

  it('proves 2-tick freshness confirmation, cache ignore, ACK suppression, RECOVERY, and ep_2 re-alerting', async () => {
    const repos = createInMemoryRepos();
    const res = await runDemoScenario(repos);

    expect(res.steps.map((s) => s.evaluatedLevel)).toEqual(EXPECTED_DEMO_SCENARIO_LEVELS);
    expect(res.steps.every((s) => s.label === 'SIMULATED')).toBe(true);
    expect(res.persistedHistoryCount).toBe(12);
    expect(res.persistedLevels).toEqual(EXPECTED_DEMO_SCENARIO_LEVELS);

    // Step 1 (WATCH #1) and Step 2 (cached WATCH) do NOT claim intents
    expect(res.steps[1]?.intentsClaimed).toBe(0);
    expect(res.steps[2]?.intentsClaimed).toBe(0);
    // Step 3 (WATCH #2) confirms WATCH in ep_1
    expect(res.steps[3]?.intentsClaimed).toBe(1);
    expect(res.steps[3]?.confirmedLevel).toBe('WATCH');
    // Step 4 (AT_RISK #1) awaits 2nd confirmation; Step 5 confirms AT_RISK
    expect(res.steps[4]?.intentsClaimed).toBe(0);
    expect(res.steps[5]?.intentsClaimed).toBe(1);
    expect(res.steps[5]?.confirmedLevel).toBe('AT_RISK');
    // Step 6 notifies CRITICAL immediately and rejects duplicate tick replay
    expect(res.steps[6]?.intentsClaimed).toBe(1);
    expect(res.steps[6]?.skippedDuplicateCount).toBe(1);
    // Step 7 after ACK is suppressed
    expect(res.steps[7]?.intentsClaimed).toBe(0);
    // Step 8 & 9 confirm RECOVERY -> SAFE and close ep_1
    expect(res.steps[8]?.intentsClaimed).toBe(0);
    expect(res.steps[9]?.intentsClaimed).toBe(1);
    expect(res.steps[9]?.episodeId).toBeUndefined();
    // Step 10 & 11 confirm WATCH in ep_2 without suppression from ep_1 ACK
    expect(res.steps[10]?.intentsClaimed).toBe(0);
    expect(res.steps[11]?.intentsClaimed).toBe(1);
    expect(res.steps[11]?.episodeId).toBe('ep_2');

    // Outbox delivered 5 dashboard notifications cleanly
    const sentKeys = res.notifications
      .filter((n) => n.status === 'SENT')
      .map((n) => n.notificationKey);
    expect(sentKeys).toEqual([
      'ESCALATION:ep_1:WATCH:1',
      'ESCALATION:ep_1:AT_RISK:2',
      'ESCALATION:ep_1:CRITICAL:3',
      'RECOVERY:ep_1:SAFE',
      'ESCALATION:ep_2:WATCH:1',
    ]);
    expect(res.dashboardNotifications).toHaveLength(5);
    expect(res.ack?.ackedLevel).toBe('CRITICAL');
  });
});
