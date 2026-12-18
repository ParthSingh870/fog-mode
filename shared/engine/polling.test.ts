import { describe, expect, it } from 'vitest';
import { computeAdaptivePolling } from './polling';

describe('shared/engine adaptive polling', () => {
  const nowIso = '2026-12-17T12:00:00+05:30';

  it.each([
    [181, 'SAFE', 60],
    [180, 'SAFE', 30],
    [61, 'SAFE', 30],
    [60, 'SAFE', 15],
    [30, 'SAFE', 15],
    [29.9, 'SAFE', 10],
    [15, 'SAFE', 10],
    [14.9, 'SAFE', 5],
    [0, 'WATCH', 5],
  ] as const)(
    'maps %s min until interchange (level=%s) to %s min interval',
    (minutesOut, riskLevel, expectedMinutes) => {
      const targetIso = new Date(Date.parse(nowIso) + minutesOut * 60_000).toISOString();
      const res = computeAdaptivePolling({
        nowIso,
        interchangeTargetIso: targetIso,
        riskLevel,
        journeyStatus: 'ACTIVE',
        usableRemaining: 200,
        effectiveLimit: 350,
      });
      expect(res.shouldMonitor).toBe(true);
      expect(res.intervalMinutes).toBe(expectedMinutes);
      expect(res.doubledForLowBudget).toBe(false);
    }
  );

  it('uses 5 min interval for AT_RISK and CRITICAL even when over 3 hours away', () => {
    const farTarget = new Date(Date.parse(nowIso) + 240 * 60_000).toISOString();
    expect(
      computeAdaptivePolling({
        nowIso,
        interchangeTargetIso: farTarget,
        riskLevel: 'AT_RISK',
        journeyStatus: 'ACTIVE',
      }).intervalMinutes
    ).toBe(5);
    expect(
      computeAdaptivePolling({
        nowIso,
        interchangeTargetIso: farTarget,
        riskLevel: 'CRITICAL',
        journeyStatus: 'ACTIVE',
      }).intervalMinutes
    ).toBe(5);
  });

  it('doubles intervals when usable budget is strictly below 25% of effective limit', () => {
    const farTarget = new Date(Date.parse(nowIso) + 240 * 60_000).toISOString();
    const low = computeAdaptivePolling({
      nowIso,
      interchangeTargetIso: farTarget,
      riskLevel: 'SAFE',
      journeyStatus: 'ACTIVE',
      usableRemaining: 24,
      effectiveLimit: 100,
    });
    expect(low.doubledForLowBudget).toBe(true);
    expect(low.intervalMinutes).toBe(120);

    const exactQuarter = computeAdaptivePolling({
      nowIso,
      interchangeTargetIso: farTarget,
      riskLevel: 'SAFE',
      journeyStatus: 'ACTIVE',
      usableRemaining: 25,
      effectiveLimit: 100,
    });
    expect(exactQuarter.doubledForLowBudget).toBe(false);
    expect(exactQuarter.intervalMinutes).toBe(60);
  });

  it('stops monitoring completed, stopped, COMPLETED_OUTCOME_UNKNOWN, or confirmed MISSED journeys, but keeps monitoring MISSED_ESTIMATED', () => {
    expect(
      computeAdaptivePolling({
        nowIso,
        riskLevel: 'MISSED',
        missedCertainty: 'CONFIRMED',
        journeyStatus: 'ACTIVE',
      }).shouldMonitor
    ).toBe(false);
    expect(
      computeAdaptivePolling({
        nowIso,
        riskLevel: 'MISSED',
        missedCertainty: 'ESTIMATED',
        journeyStatus: 'ACTIVE',
      }).shouldMonitor
    ).toBe(true);
    expect(
      computeAdaptivePolling({
        nowIso,
        riskLevel: 'SAFE',
        journeyStatus: 'STOPPED_BY_USER',
      }).shouldMonitor
    ).toBe(false);
    expect(
      computeAdaptivePolling({
        nowIso,
        riskLevel: 'UNKNOWN',
        journeyStatus: 'COMPLETED_OUTCOME_UNKNOWN',
      }).shouldMonitor
    ).toBe(false);
    expect(
      computeAdaptivePolling({
        nowIso,
        riskLevel: 'SAFE',
        journeyStatus: 'RESOLVED_MADE',
      }).shouldMonitor
    ).toBe(false);
  });
});
