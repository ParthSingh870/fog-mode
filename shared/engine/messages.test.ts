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
});
