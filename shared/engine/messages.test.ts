import { describe, expect, it } from 'vitest';
import type { RiskEvaluation } from '../types';
import {
  buildExplanation,
  buildPolicyNotificationText,
  formatMinutesAndSeconds,
  formatTelegramAlertText,
} from './messages';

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

  it('renders cautious MISSED_ESTIMATED wording and Phase 4A RECOVERY/ESTIMATED_MISSED_CLEARED/REMINDER copy', () => {
    const estEval: RiskEvaluation = {
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      transferState: 'CONNECTING_DEPARTED',
      etaA: { at: '2026-12-17T17:55:00+05:30', provenance: 'predicted' },
      etdB: { at: '2026-12-17T17:40:00+05:30', provenance: 'observed' },
      availableMinutes: -15,
      reasons: ['MISSED_ESTIMATED'],
      dataLabel: 'LIVE',
      evaluatedAt: '2026-12-17T17:42:00+05:30',
      stale: false,
    };

    const missedEstMsg = buildPolicyNotificationText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: estEval,
      alertKind: 'MISSED_ESTIMATED',
    });
    expect(missedEstMsg.en).toContain('Your connection may have been missed.');
    expect(missedEstMsg.hinglish).toContain('Aapki connecting train shayad chhoot gayi hai.');

    const recMsg = buildPolicyNotificationText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: { ...estEval, level: 'SAFE', missedCertainty: undefined, reasons: ['SAFE_MARGIN'] },
      alertKind: 'RECOVERY',
    });
    expect(recMsg.en).toContain('recovered to SAFE');
    expect(recMsg.en.toLowerCase()).not.toContain('boarded');

    const clearedMsg = buildPolicyNotificationText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: { ...estEval, level: 'AT_RISK', missedCertainty: undefined, reasons: ['MISSED_ESTIMATED_CLEARED'] },
      alertKind: 'ESTIMATED_MISSED_CLEARED',
    });
    expect(clearedMsg.en).toContain('estimated missed status');
    expect(clearedMsg.en.toLowerCase()).not.toContain('boarded');
  });

  it('formats full English and Hinglish Telegram alert text cleanly', () => {
    const ev: RiskEvaluation = {
      level: 'CRITICAL',
      etaA: { at: '2026-12-17T17:10:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-17T17:25:00+05:30', provenance: 'predicted' },
      sourceUpdatedAtA: '2026-12-17T17:09:00+05:30',
      sourceUpdatedAtB: '2026-12-17T17:09:30+05:30',
      availableMinutes: 15,
      reasons: ['CRITICAL_MARGIN_NEGATIVE'],
      dataLabel: 'SIMULATED',
      evaluatedAt: '2026-12-17T17:10:00+05:30',
      ageMinutesA: 1,
      ageMinutesB: 1,
      stale: false,
    };

    const en = formatTelegramAlertText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: ev,
      alertKind: 'ESCALATION',
      language: 'en',
    });
    expect(en).toContain('12367 -> 20801 @ PNBE');
    expect(en).toContain('CRITICAL [SIMULATED]');
    expect(en).toContain('15 min');
    expect(en).toContain('25 min');
    expect(en).toContain('Freshness:');

    const hi = formatTelegramAlertText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: ev,
      alertKind: 'ESCALATION',
      language: 'hinglish',
    });
    expect(hi).toContain('pehle');
    expect(hi).toContain('CRITICAL');
    expect(hi).toContain('Actual Arrival (12367)');
    expect(hi).toContain('Expected Departure (20801)');
  });

  it('renders chronological MISSED_CONFIRMED explanations (En & Hinglish), seconds, midnight rollover, and provenance labels', () => {
    const missedEval: RiskEvaluation = {
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      transferState: 'CONNECTING_DEPARTED',
      etaA: { at: '2026-12-18T00:11:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-18T00:07:00+05:30', provenance: 'observed' },
      availableMinutes: -4,
      reasons: ['MISSED_CONFIRMED'],
      dataLabel: 'SIMULATED',
      evaluatedAt: '2026-12-18T00:12:00+05:30',
      stale: false,
    };

    const expl = buildExplanation({
      trainANumber: '99701',
      trainBNumber: '99702',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: missedEval,
    });
    expect(expl.en).toBe(
      '[SIMULATED] Your connecting train 99702 departed PNBE at 00:07, 4 min before your incoming train 99701 arrived at 00:11. Check alternative trains.'
    );
    expect(expl.hinglish).toBe(
      '[SIMULATED] Aapki connecting train 99702 PNBE se 00:07 par nikal chuki thi. Aapki incoming train 99701 uske 4 min baad 00:11 par pahunchi. Ab alternative trains check karein.'
    );
    expect(expl.en).not.toContain('-4');

    const tgMissed = formatTelegramAlertText({
      trainANumber: '99701',
      trainBNumber: '99702',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: missedEval,
      alertKind: 'MISSED_CONFIRMED',
      language: 'en',
    });
    expect(tgMissed).toContain('Actual Arrival (99701): 00:11 IST (observed)');
    expect(tgMissed).toContain('Actual Departure (99702): 00:07 IST (observed)');
    expect(tgMissed).toContain('Missed by: 4 min | Required: 25 min');
    expect(tgMissed).not.toContain('Expected Arrival');
    expect(tgMissed).not.toContain('Available Transfer: -');

    // Cross-date midnight rollover with seconds precision (23:58:00 -> 00:11:30 = 13 min 30 s)
    const crossDateExpl = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: {
        ...missedEval,
        etaA: { at: '2026-12-18T00:11:30+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-17T23:58:00+05:30', provenance: 'observed' },
        availableMinutes: -13.5,
      },
    });
    expect(crossDateExpl.en).toContain('departed PNBE at 23:58, 13 min 30 s before');
    expect(crossDateExpl.en).toContain('arrived at 00:11');

    // MISSED_ESTIMATED never says "You have -X min" and preserves cautious wording
    const estExpl = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: {
        ...missedEval,
        missedCertainty: 'ESTIMATED',
        etaA: { at: '2026-12-18T00:11:15+05:30', provenance: 'predicted' },
        etdB: { at: '2026-12-18T00:07:00+05:30', provenance: 'observed' },
        availableMinutes: -4.25,
        reasons: ['MISSED_ESTIMATED'],
      },
    });
    expect(estExpl.en).toContain('4 min 15 s later');
    expect(estExpl.en).toContain('Your connection may have been missed.');
    expect(estExpl.en).not.toContain('You have -');
    expect(estExpl.hinglish).toContain('Aapki connecting train shayad chhoot gayi hai.');

    // Derived & scheduled-only provenance labels
    const derivedText = formatTelegramAlertText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      evaluation: {
        ...missedEval,
        level: 'WATCH',
        missedCertainty: undefined,
        etaA: { at: '2026-12-18T00:00:00+05:30', provenance: 'derived' },
        etdB: { at: '2026-12-18T00:45:00+05:30', provenance: 'scheduled' },
        availableMinutes: 45,
        reasons: ['NOT_TRACKED_YET'],
      },
      alertKind: 'UNKNOWN_NOTICE',
      language: 'en',
    });
    expect(derivedText).toContain('Estimated Arrival (12367): 00:00 IST (derived)');
    expect(derivedText).toContain('Scheduled Departure (20801): 00:45 IST (no live tracking)');
  });

  it('B7.1: formats B_DEPARTED_OUTCOME_UNKNOWN truthfully without stale/incomplete wording and keeps short post-arrival explanation neutral', () => {
    const depUnknownEval: RiskEvaluation = {
      level: 'UNKNOWN',
      stale: false,
      reasons: ['B_DEPARTED_OUTCOME_UNKNOWN'],
      dataLabel: 'LIVE',
      etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'observed' },
      availableMinutes: 120,
      sourceUpdatedAtA: '2026-12-17T12:00:00+05:30',
      sourceUpdatedAtB: '2026-12-17T12:00:00+05:30',
      ageMinutesA: 0,
      ageMinutesB: 0,
      evaluatedAt: '2026-12-17T12:00:00+05:30',
    };

    const policyText = buildPolicyNotificationText({
      evaluation: depUnknownEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
    });

    for (const bad of ['incomplete', 'stale', 'adhura', 'purana', 'safe', 'missed', 'caught', 'successfully boarded']) {
      expect(policyText.en.toLowerCase()).not.toContain(bad);
      expect(policyText.hinglish.toLowerCase()).not.toContain(bad);
    }
    expect(policyText.en).toContain('20801 departed PNBE at 12:00 IST after 12367 arrived at 10:00 IST');
    expect(policyText.en).toContain('Whether you boarded cannot be verified');
    expect(policyText.en).toContain('check alternative trains');
    expect(policyText.hinglish).toContain('12:00 IST');
    expect(policyText.hinglish).toContain('10:00 IST');
    expect(policyText.hinglish).toContain('alternative trains');

    const tgEn = formatTelegramAlertText({
      evaluation: depUnknownEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
      language: 'en',
    });
    const tgHi = formatTelegramAlertText({
      evaluation: depUnknownEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
      language: 'hinglish',
    });
    expect(tgEn).toContain('Whether you boarded cannot be verified');
    expect(tgEn.toLowerCase()).not.toContain('stale');
    expect(tgEn.toLowerCase()).not.toContain('incomplete');
    expect(tgHi).toContain('alternative trains');
    expect(tgHi.toLowerCase()).not.toContain('adhura');
    expect(tgHi.toLowerCase()).not.toContain('purana');

    // Short post-arrival explanation when gap level is SAFE stays neutral without saying "comfortable" or "safe"
    const shortPostArrival = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      evaluation: {
        level: 'SAFE',
        stale: false,
        reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'SAFE_MARGIN'],
        dataLabel: 'LIVE',
        etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'predicted' },
        connectionGapMinutes: 120,
        elapsedSinceArrivalMinutes: 118,
        timeUntilDepartureMinutes: 2,
        transferState: 'ARRIVED_PROGRESS_UNKNOWN',
        availableMinutes: 120,
        evaluatedAt: '2026-12-17T11:58:00+05:30',
      },
    });
    expect(shortPostArrival.en).toContain('Only 2 min remain');
    expect(shortPostArrival.en).toContain('check your platform and proceed promptly');
    expect(shortPostArrival.en.toLowerCase()).not.toContain('comfortable');
    expect(shortPostArrival.en.toLowerCase()).not.toContain('safe');

    // B7.1A: post-arrival RECOVERY notification with 2m remaining never says "SAFE zone" or "comfortable"
    const postArrivalRecoveryShort = buildPolicyNotificationText({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
      evaluation: {
        level: 'SAFE',
        stale: false,
        reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'SAFE_MARGIN'],
        dataLabel: 'LIVE',
        etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'predicted' },
        connectionGapMinutes: 120,
        elapsedSinceArrivalMinutes: 118,
        timeUntilDepartureMinutes: 2,
        transferState: 'ARRIVED_PROGRESS_UNKNOWN',
        availableMinutes: 120,
        evaluatedAt: '2026-12-17T11:58:00+05:30',
      },
    });
    expect(postArrivalRecoveryShort.en).toContain('only 2 min remain before departure');
    expect(postArrivalRecoveryShort.en).toContain('transfer progress is unconfirmed');
    expect(postArrivalRecoveryShort.en.toLowerCase()).not.toContain('safe');
    expect(postArrivalRecoveryShort.en.toLowerCase()).not.toContain('comfortable');
    expect(postArrivalRecoveryShort.hinglish).toContain('sirf 2 min bache hain');
    expect(postArrivalRecoveryShort.hinglish.toLowerCase()).not.toContain('safe');

    // B7.1A: B_DEPARTED_OUTCOME_UNKNOWN with predicted/derived Train A arrival never describes it as observed fact
    const predDepOutcomeEval: RiskEvaluation = {
      ...depUnknownEval,
      etaA: { at: '2026-12-17T11:50:00+05:30', provenance: 'predicted' },
      etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'observed' },
      availableMinutes: 10,
    };
    for (const rendered of [
      buildExplanation({
        evaluation: predDepOutcomeEval,
        trainANumber: '12367',
        trainBNumber: '20801',
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 15,
      }),
      buildPolicyNotificationText({
        evaluation: predDepOutcomeEval,
        trainANumber: '12367',
        trainBNumber: '20801',
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 15,
        alertKind: 'UNKNOWN_NOTICE',
      }),
    ]) {
      expect(rendered.en).toContain('not yet observed');
      expect(rendered.en.toLowerCase()).not.toContain('arrived');
      expect(rendered.en.toLowerCase()).not.toContain('safe');
      expect(rendered.hinglish).toContain('observe nahi hua hai');
      expect(rendered.hinglish.toLowerCase()).not.toContain('pahunchi thi');
    }

    // B7.1B boundary 1: observed equal arrival and departure timestamps (same-day and midnight UTC/IST instant equality)
    for (const [etaIso, etdIso, hmLabel] of [
      ['2026-12-17T12:00:00+05:30', '2026-12-17T12:00:00+05:30', '12:00 IST'],
      ['2026-12-17T18:30:00Z', '2026-12-18T00:00:00+05:30', '00:00 IST'],
    ] as const) {
      const equalObservedEval: RiskEvaluation = {
        ...depUnknownEval,
        etaA: { at: etaIso, provenance: 'observed' },
        etdB: { at: etdIso, provenance: 'observed' },
        availableMinutes: 0,
      };
      for (const rendered of [
        buildExplanation({
          evaluation: equalObservedEval,
          trainANumber: '12367',
          trainBNumber: '20801',
          interchangeStation: 'PNBE',
          requiredTransferMinutes: 15,
        }),
        buildPolicyNotificationText({
          evaluation: equalObservedEval,
          trainANumber: '12367',
          trainBNumber: '20801',
          interchangeStation: 'PNBE',
          requiredTransferMinutes: 15,
          alertKind: 'UNKNOWN_NOTICE',
        }),
      ]) {
        expect(rendered.en).toContain('Both trains');
        expect(rendered.en).toContain(hmLabel);
        expect(rendered.en).toContain('Train timings alone cannot confirm whether you boarded');
        expect(rendered.en.toLowerCase()).not.toContain('after ');
        expect(rendered.hinglish).toContain('ek hi samay');
        expect(rendered.hinglish).toContain(hmLabel);
      }

      const tgEqualEn = formatTelegramAlertText({
        evaluation: equalObservedEval,
        trainANumber: '12367',
        trainBNumber: '20801',
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 15,
        alertKind: 'UNKNOWN_NOTICE',
        language: 'en',
      });
      expect(tgEqualEn).toContain('Both trains');
      expect(tgEqualEn.toLowerCase()).not.toContain('after 12367 arrived');
    }

    // Equal timestamps when Train A is predicted still reports predicted as not yet observed
    const equalPredEval: RiskEvaluation = {
      ...depUnknownEval,
      etaA: { at: '2026-12-17T12:00:00+05:30', provenance: 'predicted' },
      etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'observed' },
      availableMinutes: 0,
    };
    const equalPredMsg = buildPolicyNotificationText({
      evaluation: equalPredEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
    });
    expect(equalPredMsg.en).toContain('not yet observed');
    expect(equalPredMsg.en).not.toContain('Both trains');

    // Midnight crossing with distinct observed timestamps still uses "after ... arrived"
    const midnightDiffEval: RiskEvaluation = {
      ...depUnknownEval,
      etaA: { at: '2026-12-17T23:50:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-18T00:10:00+05:30', provenance: 'observed' },
      availableMinutes: 20,
    };
    const midnightDiffMsg = buildPolicyNotificationText({
      evaluation: midnightDiffEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
    });
    expect(midnightDiffMsg.en).toContain('20801 departed PNBE at 00:10 IST after 12367 arrived at 23:50 IST');

    // B7.1B boundary 2: timeUntilDepartureMinutes === 0 says departure is due now & unconfirmed (not "has passed"), while < 0 preserves overdue wording
    const dueNowEval: RiskEvaluation = {
      level: 'SAFE',
      stale: false,
      reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'SAFE_MARGIN'],
      dataLabel: 'LIVE',
      etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-17T12:00:00+05:30', provenance: 'predicted' },
      connectionGapMinutes: 120,
      elapsedSinceArrivalMinutes: 120,
      timeUntilDepartureMinutes: 0,
      transferState: 'ARRIVED_PROGRESS_UNKNOWN',
      availableMinutes: 120,
      evaluatedAt: '2026-12-17T12:00:00+05:30',
    };
    const dueNowExpl = buildExplanation({
      evaluation: dueNowEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
    });
    const dueNowRec = buildPolicyNotificationText({
      evaluation: dueNowEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
    });
    for (const rendered of [dueNowExpl, dueNowRec]) {
      expect(rendered.en).toContain('due now');
      expect(rendered.en).toContain('unconfirmed');
      expect(rendered.en.toLowerCase()).not.toContain('has passed');
      expect(rendered.hinglish).toContain('due hai');
      expect(rendered.hinglish.toLowerCase()).not.toContain('beet chuka');
    }
    const dueNowTgEn = formatTelegramAlertText({
      evaluation: dueNowEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
      language: 'en',
    });
    expect(dueNowTgEn).toContain('Departure due now (unconfirmed)');
    expect(dueNowTgEn.toLowerCase()).not.toContain('has passed');

    const overdueEval: RiskEvaluation = {
      ...dueNowEval,
      level: 'CRITICAL',
      timeUntilDepartureMinutes: -2,
      elapsedSinceArrivalMinutes: 122,
      evaluatedAt: '2026-12-17T12:02:00+05:30',
    };
    const overdueExpl = buildExplanation({
      evaluation: overdueEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
    });
    const overdueRec = buildPolicyNotificationText({
      evaluation: overdueEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
    });
    expect(overdueExpl.en).toContain('has passed without observed departure confirmation');
    expect(overdueExpl.hinglish).toContain('beet chuka hai');
    expect(overdueRec.en).toContain('has passed without observed departure confirmation');
    expect(overdueRec.hinglish).toContain('beet chuka hai');

    // B7.2: pre-arrival & post-arrival WATCH improvement messages (English, Hinglish, Telegram)
    const preArrivalImpEval: RiskEvaluation = {
      level: 'WATCH',
      stale: false,
      reasons: ['WATCH_BUFFER_TIGHT'],
      dataLabel: 'LIVE',
      transferState: 'BEFORE_ARRIVAL',
      etaA: { at: '2026-12-17T10:20:00+05:30', provenance: 'predicted' },
      etdB: { at: '2026-12-17T10:50:00+05:30', provenance: 'predicted' },
      availableMinutes: 30,
      evaluatedAt: '2026-12-17T10:00:00+05:30',
    };
    const preImpMsg = buildPolicyNotificationText({
      evaluation: preArrivalImpEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
      notifyLevel: 'WATCH',
    });
    expect(preImpMsg.en).toContain('has improved since the earlier warning. The transfer is still tight. Continue monitoring both trains and check platform updates.');
    expect(preImpMsg.hinglish).toContain('pehle se behtar hua hai. Transfer abhi bhi tight hai.');
    for (const forbidden of ['guaranteed', 'successful transfer', 'confirmed boarding', 'no further action', 'safe']) {
      expect(preImpMsg.en.toLowerCase()).not.toContain(forbidden);
      expect(preImpMsg.hinglish.toLowerCase()).not.toContain(forbidden);
    }

    const preImpTgEn = formatTelegramAlertText({
      evaluation: preArrivalImpEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
      notifyLevel: 'WATCH',
      language: 'en',
    });
    expect(preImpTgEn).toContain('FOG MODE CONNECTION IMPROVED [LIVE]');
    expect(preImpTgEn).toContain('has improved since the earlier warning');

    const postArrivalImpEval: RiskEvaluation = {
      level: 'WATCH',
      stale: false,
      reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'WATCH_BUFFER_TIGHT'],
      dataLabel: 'LIVE',
      transferState: 'ARRIVED_PROGRESS_UNKNOWN',
      etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
      etdB: { at: '2026-12-17T10:35:00+05:30', provenance: 'predicted' },
      connectionGapMinutes: 35,
      elapsedSinceArrivalMinutes: 15,
      timeUntilDepartureMinutes: 20,
      availableMinutes: 35,
      evaluatedAt: '2026-12-17T10:15:00+05:30',
    };
    const postImpMsg = buildPolicyNotificationText({
      evaluation: postArrivalImpEval,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'RECOVERY',
      notifyLevel: 'WATCH',
    });
    expect(postImpMsg.en).toContain('20 min remain');
    expect(postImpMsg.en).toContain('transfer progress is unconfirmed');
    expect(postImpMsg.hinglish).toContain('20 min bache hain');
    expect(postImpMsg.hinglish).toContain('transfer progress confirm nahi hai');
  });
});

describe('post-arrival passenger guidance', () => {
  it('uses the profile duration with a 30-minute floor for explanation and recovery wording', () => {
    for (const [required, remaining, caution] of [
      [15, 29, true], [25, 30, false], [30, 30, false],
      [35, 32, true], [35, 35, false], [45, 40, true],
      [45, 45, false], [60, 50, true], [60, 61, false],
    ] as const) {
      const departure = '2026-12-19T12:00:00+05:30';
      const evaluation: RiskEvaluation = {
        level: 'SAFE', transferState: 'ARRIVED_PROGRESS_UNKNOWN',
        etaA: { at: '2026-12-19T10:00:00+05:30', provenance: 'observed' },
        etdB: { at: departure, provenance: 'predicted' },
        timeUntilDepartureMinutes: remaining, availableMinutes: 120,
        evaluatedAt: new Date(Date.parse(departure) - remaining * 60_000).toISOString(),
        stale: false, dataLabel: 'SIMULATED', reasons: ['TRANSFER_PROGRESS_UNKNOWN'],
      };
      const ctx = {
        evaluation, requiredTransferMinutes: required, trainANumber: '99201',
        trainBNumber: '99202', interchangeStation: 'PNBE',
      };
      expect(buildExplanation(ctx).en.includes('Only ')).toBe(caution);
      expect(buildExplanation(ctx).hinglish.includes('Ab sirf')).toBe(caution);
      for (const notifyLevel of ['SAFE', 'WATCH'] as const) {
        const recovery = { ...ctx, alertKind: 'RECOVERY' as const, notifyLevel };
        const text = buildPolicyNotificationText(recovery);
        expect(text.en.includes('Check your platform immediately')).toBe(caution);
        expect(text.hinglish.includes('Turant platform')).toBe(caution);
        expect(formatTelegramAlertText({ ...recovery, language: 'en' })).toContain(text.en);
        expect(formatTelegramAlertText({ ...recovery, language: 'hinglish' })).toContain(text.hinglish);
      }
    }
  });
});
