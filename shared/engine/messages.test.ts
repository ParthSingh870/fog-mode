import { describe, expect, it } from 'vitest';
import type { RiskEvaluation } from '../types';
import { buildExplanation, formatMinutesAndSeconds } from './messages';

describe('shared/engine messages', () => {
  it('formats minutes and seconds cleanly without altering engine precision', () => {
    expect(formatMinutesAndSeconds(2455 / 60)).toBe('40 min 55 s');
    expect(formatMinutesAndSeconds(15)).toBe('15 min');
    expect(formatMinutesAndSeconds(-4 - 5 / 60)).toBe('-4 min 5 s');
  });

  it('renders both English and Hinglish explanations for WATCH with data label', () => {
    const evaluation: RiskEvaluation = {
      level: 'WATCH',
      etaA: { at: '2026-12-10T17:27:48+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-10T18:08:43+05:30', provenance: 'observed' },
      scheduledArrivalA: '2026-12-10T16:48:00+05:30',
      scheduledDepartureB: '2026-12-10T17:30:00+05:30',
      availableMinutes: 2455 / 60,
      marginMinutes: 2455 / 60 - 25,
      reasons: ['BOTH_TRAINS_DELAYED', 'WATCH_BUFFER_TIGHT'],
      dataLabel: 'RECORDED',
      evaluatedAt: '2026-12-10T17:27:48+05:30',
      stale: false,
    };

    const text = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation,
    });

    expect(text.en).toContain('[RECORDED]');
    expect(text.en).toContain('40 min 55 s');
    expect(text.en).toContain('25 min');
    expect(text.en).toContain('Keep watching');
    expect(text.hinglish).toContain('[RECORDED]');
    expect(text.hinglish).toContain('40 min 55 s');
    expect(text.hinglish.toLowerCase()).toContain('nazar rakhein');
  });

  it('renders urgent go-now wording when A already arrived and B is still at station with CRITICAL', () => {
    const evaluation: RiskEvaluation = {
      level: 'CRITICAL',
      etaA: { at: '2026-12-10T17:20:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-10T17:35:00+05:30', provenance: 'predicted' },
      availableMinutes: 15,
      marginMinutes: -10,
      reasons: ['CRITICAL_MARGIN_NEGATIVE'],
      dataLabel: 'SIMULATED',
      evaluatedAt: '2026-12-10T17:25:00+05:30',
      stale: false,
    };

    const text = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation,
    });

    expect(text.en.toLowerCase()).toContain('go now');
    expect(text.hinglish.toLowerCase()).toContain('turant niklein');
  });

  it('renders honest UNKNOWN guidance for stale data', () => {
    const evaluation: RiskEvaluation = {
      level: 'UNKNOWN',
      reasons: ['STALE_DATA'],
      dataLabel: 'LIVE',
      evaluatedAt: '2026-12-10T17:40:00+05:30',
      stale: true,
    };

    const text = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation,
    });

    expect(text.en).toContain('stale');
    expect(text.en).toContain('Do not assume it is safe');
    expect(text.hinglish).toContain('safe na maanein');
  });

  it('renders live post-arrival remaining time (13 min 33 s) without claiming 77 min 41 s is available', () => {
    const evaluation: RiskEvaluation = {
      level: 'WATCH',
      transferState: 'ARRIVED_PROGRESS_UNKNOWN',
      etaA: { at: '2026-12-17T17:08:19+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-17T18:26:00+05:30', provenance: 'predicted' },
      connectionGapMinutes: 77 + 41 / 60,
      availableMinutes: 77 + 41 / 60,
      timeUntilDepartureMinutes: 13 + 33 / 60,
      elapsedSinceArrivalMinutes: 64 + 8 / 60,
      reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'WATCH_BUFFER_TIGHT'],
      dataLabel: 'LIVE',
      evaluatedAt: '2026-12-17T18:12:27+05:30',
      stale: false,
    };

    const text = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation,
    });

    expect(text.en).toContain('arrived at 17:08');
    expect(text.en).toContain('18:26');
    expect(text.en).toContain('13 min 33 s');
    expect(text.en).toContain('check your platform');
    expect(text.en).not.toContain('77 min');
    expect(text.en.toLowerCase()).not.toContain('comfortable');

    expect(text.hinglish).toContain('17:08');
    expect(text.hinglish).toContain('18:26');
    expect(text.hinglish).toContain('13 min 33 s');
    expect(text.hinglish).not.toContain('77 min');
  });

  it('renders clear En & Hinglish UNKNOWN messages for missing/future freshness, mixed labels, and protected budget (Fixes D, E, H)', () => {
    const cases: Array<{ reason: RiskEvaluation['reasons'][number]; enMatch: RegExp; hiMatch: RegExp }> = [
      { reason: 'MISSING_SOURCE_FRESHNESS', enMatch: /timestamp is missing/i, hiMatch: /timestamp missing/i },
      { reason: 'FUTURE_SOURCE_TIMESTAMP', enMatch: /in the future/i, hiMatch: /aage ke samay/i },
      { reason: 'INVALID_FUTURE_OBSERVED_EVENT', enMatch: /in the future/i, hiMatch: /aage ke samay/i },
      { reason: 'MIXED_DATA_LABELS', enMatch: /do not match/i, hiMatch: /match nahi/i },
      { reason: 'DATA_MODE_MISMATCH', enMatch: /do not match/i, hiMatch: /match nahi/i },
      { reason: 'API_BUDGET_PROTECTED', enMatch: /protect API quota/i, hiMatch: /quota bachane/i },
    ];

    for (const c of cases) {
      const res = buildExplanation({
        trainANumber: '12367',
        trainBNumber: '20801',
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 25,
        evaluation: {
          level: 'UNKNOWN',
          reasons: [c.reason],
          dataLabel: 'LIVE',
          evaluatedAt: '2026-12-17T18:00:00+05:30',
          stale: true,
        },
      });
      expect(res.en).toMatch(c.enMatch);
      expect(res.hinglish).toMatch(c.hiMatch);
    }
  });
});
