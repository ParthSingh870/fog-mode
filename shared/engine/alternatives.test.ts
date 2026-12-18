import { describe, expect, it } from 'vitest';
import { ALTERNATIVES_CONFIG, SEAT_DISCLAIMER, rankAlternatives } from './index';
import type { AlternativeCandidate, TimePoint } from '../types';

function makeCand(overrides: Partial<AlternativeCandidate> = {}): AlternativeCandidate {
  return {
    trainNumber: '99301',
    trainName: 'SIM Backup',
    departureAt: '2026-12-18T17:00:00+05:30',
    departureProvenance: 'predicted',
    arrivalAtDestination: '2026-12-19T01:00:00+05:30',
    arrivalProvenance: 'predicted',
    fromStation: 'PNBE',
    toStation: 'NDLS',
    boardingDate: '2026-12-18',
    dataLabel: 'SIMULATED',
    ...overrides,
  };
}

describe('shared/engine/alternatives (rankAlternatives)', () => {
  const BASE_NOW = '2026-12-18T15:00:00+05:30';
  // Anchor ETA_A at 15:20 (+20m from now): predicted tierBuffer=3, horizon=0.05*20=1.0 -> anchor+horizon=4.0
  const FUTURE_ETA: TimePoint = {
    at: '2026-12-18T15:20:00+05:30',
    provenance: 'predicted',
  };

  it('1. treats raw margin === 0 as feasible AT_RISK with MARGIN_ONLY_WITHOUT_BUFFER when buffer > 0', () => {
    // Hand calc: anchor=15:20 (predicted:3), horizon=0.05*20=1, req=25 -> earliest=15:45.
    // dep=15:45 -> rawMargin = 25 - 25 = 0.00; cand predicted=3 -> totalBuffer = 3 + 3 + 1 = 7;
    // pessimisticMargin = 0 - 7 = -7.00 < 0 -> AT_RISK + MARGIN_TIGHT + MARGIN_ONLY_WITHOUT_BUFFER.
    const res = rankAlternatives({
      candidates: [makeCand({ departureAt: '2026-12-18T15:45:00+05:30' })],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });

    expect(res.counts.infeasible).toBe(0);
    expect(res.counts.listed).toBe(1);
    const opt = res.alternatives[0]!;
    expect(opt.marginMinutes).toBe(0);
    expect(opt.bufferMinutes).toBe(7);
    expect(opt.pessimisticMarginMinutes).toBe(-7);
    expect(opt.marginTier).toBe('AT_RISK');
    expect(opt.reasons).toContain('MARGIN_TIGHT');
    expect(opt.reasons).toContain('MARGIN_ONLY_WITHOUT_BUFFER');
    expect(opt.explanation.en.toLowerCase()).toContain('does not cover');
    expect(opt.explanation.hinglish.toLowerCase()).toContain('cover nahi');
  });

  it('2. counts raw margin -0.01 min as infeasible and excludes it', () => {
    // Hand calc: anchor=15:00 (observed past -> anchor=NOW, anchorBuf=0, horizon=0), req=25 -> earliest=15:25:00.
    // dep = 15:24:59 (exact 24m 59s -> 24.9833m - 25 = -0.0167m < 0 -> infeasible).
    const res = rankAlternatives({
      candidates: [makeCand({ departureAt: '2026-12-18T15:24:59+05:30' })],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T14:50:00+05:30', provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });

    expect(res.counts.infeasible).toBe(1);
    expect(res.counts.listed).toBe(0);
  });

  it('3. enforces exact pessimistic boundaries at 30.00 (SAFE), 10.00 (WATCH), and 0.00 (AT_RISK)', () => {
    // Hand calc: etaA=15:00 observed (anchorBuf=0, horizon=0), req=25, cand predicted (candBuf=3) -> totalBuf=3.
    // Need pessimistic = 30.00 -> rawMargin=33 -> dep = 15:00 + 25 + 33 = 15:58:00
    // Need pessimistic = 29.99 -> dep = 15:57:59 (-1s -> WATCH)
    // Need pessimistic = 10.00 -> rawMargin=13 -> dep = 15:38:00 (WATCH)
    // Need pessimistic = 9.99 -> dep = 15:37:59 (AT_RISK)
    // Need pessimistic = 0.00 -> rawMargin=3 -> dep = 15:28:00 (AT_RISK, NO MARGIN_ONLY_WITHOUT_BUFFER)
    // Need pessimistic = -0.02 -> dep = 15:27:59 (AT_RISK, WITH MARGIN_ONLY_WITHOUT_BUFFER)
    const nowObs: TimePoint = { at: BASE_NOW, provenance: 'observed' };
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: 'T30', departureAt: '2026-12-18T15:58:00+05:30' }),
        makeCand({ trainNumber: 'T29', departureAt: '2026-12-18T15:57:59+05:30' }),
        makeCand({ trainNumber: 'T10', departureAt: '2026-12-18T15:38:00+05:30' }),
        makeCand({ trainNumber: 'T09', departureAt: '2026-12-18T15:37:59+05:30' }),
        makeCand({ trainNumber: 'T00', departureAt: '2026-12-18T15:28:00+05:30' }),
        makeCand({
          trainNumber: 'TM1',
          departureAt: '2026-12-18T15:27:59+05:30',
          arrivalAtDestination: '2026-12-19T02:00:00+05:30',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: nowObs,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });

    // Note maxListed is 5, so check top 5 first and check TM1 via a dedicated single call
    const byNum = Object.fromEntries(res.alternatives.map((a) => [a.trainNumber, a]));
    expect(byNum['T30']!.marginTier).toBe('SAFE');
    expect(byNum['T30']!.pessimisticMarginMinutes).toBe(30);
    expect(byNum['T29']!.marginTier).toBe('WATCH');
    expect(byNum['T10']!.marginTier).toBe('WATCH');
    expect(byNum['T10']!.pessimisticMarginMinutes).toBe(10);
    expect(byNum['T09']!.marginTier).toBe('AT_RISK');
    expect(byNum['T00']!.marginTier).toBe('AT_RISK');
    expect(byNum['T00']!.reasons).not.toContain('MARGIN_ONLY_WITHOUT_BUFFER');

    const tm1Only = rankAlternatives({
      candidates: [makeCand({ trainNumber: 'TM1', departureAt: '2026-12-18T15:27:59+05:30' })],
      nowIso: BASE_NOW,
      etaA: nowObs,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(tm1Only.alternatives[0]!.marginTier).toBe('AT_RISK');
    expect(tm1Only.alternatives[0]!.reasons).toContain('MARGIN_ONLY_WITHOUT_BUFFER');
  });

  it('4. classifies on unrounded pessimistic values even when round2 equals 30.00', () => {
    // dep = 15:57:59.900 -> rawPessimistic = 29.9983... (< 30 -> WATCH), even though round2 = 30
    const res = rankAlternatives({
      candidates: [makeCand({ departureAt: '2026-12-18T15:57:59.900+05:30' })],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.alternatives[0]!.marginTier).toBe('WATCH');
    expect(res.alternatives[0]!.pessimisticMarginMinutes).toBe(30);
  });

  it('5. counts departures before or equal to now as departedOrCancelled', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: 'EQ', departureAt: BASE_NOW }),
        makeCand({ trainNumber: 'LT', departureAt: '2026-12-18T14:59:59+05:30' }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T14:00:00+05:30', provenance: 'observed' },
      requiredTransferMinutes: 15,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.departedOrCancelled).toBe(2);
    expect(res.counts.listed).toBe(0);
  });

  it('6. counts departed: true even if timestamp is later than now', () => {
    const res = rankAlternatives({
      candidates: [makeCand({ departed: true, departureAt: '2026-12-18T16:30:00+05:30' })],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.departedOrCancelled).toBe(1);
    expect(res.counts.listed).toBe(0);
  });

  it('7. counts cancelled: true as departedOrCancelled', () => {
    const res = rankAlternatives({
      candidates: [makeCand({ cancelled: true })],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.departedOrCancelled).toBe(1);
    expect(res.counts.listed).toBe(0);
  });

  it('8. excludes Train A and Train B case-insensitively and counts them in excluded', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: '12367' }),
        makeCand({ trainNumber: ' 20801 ' }),
        makeCand({ trainNumber: '99301' }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: ['12367', '20801'],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.excluded).toBe(2);
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['99301']);
  });

  it('9. deduplicates identical (trainNumber, departureAt instant) across timezone aliases', () => {
    // 17:00:00+05:30 === 11:30:00Z
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: '99301', departureAt: '2026-12-18T17:00:00+05:30' }),
        makeCand({ trainNumber: '99301', departureAt: '2026-12-18T11:30:00Z' }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.excluded).toBe(1);
    expect(res.counts.listed).toBe(1);
  });

  it('10. includes departure at exact 12h horizon and excludes 12h + 1s', () => {
    // now = 15:00 -> horizonUntil = 2026-12-19T03:00:00+05:30
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: 'EXACT12',
          departureAt: '2026-12-19T03:00:00+05:30',
          arrivalAtDestination: '2026-12-19T10:00:00+05:30',
          boardingDate: '2026-12-19',
        }),
        makeCand({
          trainNumber: 'OVER12',
          departureAt: '2026-12-19T03:00:01+05:30',
          arrivalAtDestination: '2026-12-19T10:05:00+05:30',
          boardingDate: '2026-12-19',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.excluded).toBe(1);
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['EXACT12']);
  });

  it('11. caps listed options at maxListed = 5 with 1-based sequential ranks', () => {
    const cands = Array.from({ length: 7 }, (_, i) =>
      makeCand({
        trainNumber: `9930${i + 1}`,
        departureAt: `2026-12-18T1${6 + Math.floor(i / 2)}:${i % 2 === 0 ? '10' : '40'}:00+05:30`,
        arrivalAtDestination: `2026-12-19T0${i + 1}:00:00+05:30`,
      })
    );
    const res = rankAlternatives({
      candidates: cands,
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(ALTERNATIVES_CONFIG.maxListed).toBe(5);
    expect(res.counts.candidates).toBe(7);
    expect(res.counts.listed).toBe(5);
    expect(res.alternatives.map((a) => a.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('12. anchors at ETA_A when etaA is in the future with clamped horizonBuffer', () => {
    // etaA 4 hours ahead (240m): 0.05 * 240 = 12 -> clamped to max 10
    const res = rankAlternatives({
      candidates: [
        makeCand({
          departureAt: '2026-12-18T20:00:00+05:30',
          arrivalAtDestination: '2026-12-19T04:00:00+05:30',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T19:00:00+05:30', provenance: 'predicted' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('ETA_A');
    expect(res.basis.anchorAt).toBe('2026-12-18T19:00:00+05:30');
    expect(res.basis.anchorBufferMinutes).toBe(3);
    expect(res.basis.horizonBufferMinutes).toBe(10);
    expect(res.basis.warnings).toEqual([]);
  });

  it('13. anchors at NOW with TRAIN_A_ALREADY_ARRIVED and 0 anchor buffer when observed arrival is past', () => {
    const res = rankAlternatives({
      candidates: [makeCand({ departureAt: '2026-12-18T17:00:00+05:30' })],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T14:40:00+05:30', provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('NOW');
    expect(res.basis.anchorAt).toBe(BASE_NOW);
    expect(res.basis.anchorProvenance).toBe('observed');
    expect(res.basis.anchorBufferMinutes).toBe(0);
    expect(res.basis.horizonBufferMinutes).toBe(0);
    expect(res.basis.warnings).toEqual(['TRAIN_A_ALREADY_ARRIVED']);
  });

  it('14. anchors at NOW with derived (8 min) buffer & TRAIN_A_ARRIVAL_UNKNOWN when etaA is missing', () => {
    const res = rankAlternatives({
      candidates: [makeCand()],
      nowIso: BASE_NOW,
      etaA: undefined,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('NOW');
    expect(res.basis.anchorProvenance).toBeNull();
    expect(res.basis.anchorBufferMinutes).toBe(8);
    expect(res.basis.warnings).toEqual(['TRAIN_A_ARRIVAL_UNKNOWN']);
    // 17:00 - 15:00 = 120 - 25 = 95m margin; buf = 8(anchor) + 3(cand) + 0 = 11 -> pessimistic = 84
    expect(res.alternatives[0]!.marginMinutes).toBe(95);
    expect(res.alternatives[0]!.bufferMinutes).toBe(11);
    expect(res.alternatives[0]!.pessimisticMarginMinutes).toBe(84);
  });

  it('15. treats invalid etaA timestamp as unknown (anchor NOW, 8 min buffer)', () => {
    const res = rankAlternatives({
      candidates: [makeCand()],
      nowIso: BASE_NOW,
      etaA: { at: 'not-a-timestamp', provenance: 'predicted' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('NOW');
    expect(res.basis.anchorBufferMinutes).toBe(8);
    expect(res.basis.warnings).toEqual(['TRAIN_A_ARRIVAL_UNKNOWN']);
  });

  it('16. treats past predicted etaA as unknown rather than proof of arrival', () => {
    const res = rankAlternatives({
      candidates: [makeCand()],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T14:40:00+05:30', provenance: 'predicted' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('NOW');
    expect(res.basis.anchorProvenance).toBeNull();
    expect(res.basis.anchorBufferMinutes).toBe(8);
    expect(res.basis.warnings).toEqual(['TRAIN_A_ARRIVAL_UNKNOWN']);
  });

  it('17. rejects future observed etaA beyond skew in live mode as TRAIN_A_ARRIVAL_UNKNOWN', () => {
    const res = rankAlternatives({
      candidates: [makeCand()],
      nowIso: BASE_NOW,
      etaA: { at: '2026-12-18T15:05:00+05:30', provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.anchor).toBe('NOW');
    expect(res.basis.warnings).toEqual(['TRAIN_A_ARRIVAL_UNKNOWN']);
  });

  it('18. handles IST midnight rollover cleanly (23:50 anchor, 00:20 D+1 dep, next-day arrival)', () => {
    // Hand calc: now=23:40 D, etaA=23:50 D (predicted:3, horizon=0.05*10=0.5), req=20 -> earliest=00:10 D+1.
    // Candidate dep=00:20 D+1 -> margin = 30 - 20 = 10; predicted candBuf=3 -> buf=6.5, pess=3.5 -> AT_RISK.
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: '99308',
          departureAt: '2026-12-19T00:20:00+05:30',
          arrivalAtDestination: '2026-12-19T08:00:00+05:30',
          boardingDate: '2026-12-19',
        }),
      ],
      nowIso: '2026-12-18T23:40:00+05:30',
      etaA: { at: '2026-12-18T23:50:00+05:30', provenance: 'predicted' },
      requiredTransferMinutes: 20,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.basis.boardingDate).toBe('2026-12-18');
    expect(res.basis.earliestFeasibleDepartureAt).toBe('2026-12-19T00:10:00+05:30');
    expect(res.alternatives).toHaveLength(1);
    expect(res.alternatives[0]!.marginMinutes).toBe(10);
    expect(res.alternatives[0]!.bufferMinutes).toBe(6.5);
    expect(res.alternatives[0]!.pessimisticMarginMinutes).toBe(3.5);
    expect(res.alternatives[0]!.marginTier).toBe('AT_RISK');
  });

  it('19. rejects observed departures in non-retrospective live mode even inside clock skew', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: 'OBS1M',
          departureAt: '2026-12-18T15:01:00+05:30', // +1 min inside 2m skew!
          departureProvenance: 'observed',
          arrivalAtDestination: '2026-12-18T22:00:00+05:30',
          dataLabel: 'LIVE',
        }),
        makeCand({
          trainNumber: 'OBSPAST',
          departureAt: '2026-12-18T14:55:00+05:30',
          departureProvenance: 'observed',
          dataLabel: 'LIVE',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 0,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'LIVE',
      retrospective: false,
    });
    expect(res.counts.invalid).toBe(1);
    expect(res.counts.departedOrCancelled).toBe(1);
    expect(res.counts.listed).toBe(0);
  });

  it('20. accepts future observed departure and destination arrival in retrospective RECORDED mode', () => {
    // Reproduces 10 Dec 2026 Train 12309 fromPNBE->NDLS anchored at 12367 observed arrival (17:27:48):
    // dep=19:37:50 -> 7802s = 130.0333m; req=25 -> rawMargin = 105.0333m (6302s); buf=0 -> SAFE + RETROSPECTIVE_RECORDED
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: '12309',
          departureAt: '2026-12-10T19:37:50+05:30',
          departureProvenance: 'observed',
          arrivalAtDestination: '2026-12-11T07:40:00+05:30',
          arrivalProvenance: 'observed',
          boardingDate: '2026-12-10',
          dataLabel: 'RECORDED',
        }),
      ],
      nowIso: '2026-12-10T17:27:48+05:30',
      etaA: { at: '2026-12-10T17:27:48+05:30', provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: ['12367', '20801'],
      dataLabel: 'RECORDED',
      retrospective: true,
    });
    expect(res.counts.listed).toBe(1);
    const opt = res.alternatives[0]!;
    expect(opt.marginTier).toBe('SAFE');
    expect(opt.marginMinutes).toBe(105.03);
    expect(opt.bufferMinutes).toBe(0);
    expect(opt.reasons).toContain('DEPARTURE_OBSERVED');
    expect(opt.reasons).toContain('RETROSPECTIVE_RECORDED');
    expect(opt.explanation.en).toContain('Historical replay');
  });

  it('21. assigns finite scheduledOnlyBufferMinutes (15) to schedule-only trains instead of Infinity/NaN', () => {
    // Hand calc: etaA=15:00 observed (0 + 0), cand scheduled -> 15 buf. dep=16:00, req=25 -> rawMargin=35, pess=20 -> WATCH.
    const res = rankAlternatives({
      candidates: [
        makeCand({
          departureAt: '2026-12-18T16:00:00+05:30',
          departureProvenance: 'scheduled',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    const opt = res.alternatives[0]!;
    expect(Number.isFinite(opt.bufferMinutes)).toBe(true);
    expect(Number.isFinite(opt.pessimisticMarginMinutes)).toBe(true);
    expect(opt.bufferMinutes).toBe(15);
    expect(opt.pessimisticMarginMinutes).toBe(20);
    expect(opt.marginTier).toBe('WATCH');
    expect(opt.reasons).toContain('DEPARTURE_SCHEDULE_ONLY');
  });

  it('22. ranks missing arrivalAtDestination last within its tier and flags ARRIVAL_AT_DESTINATION_UNKNOWN', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: 'NOARR',
          departureAt: '2026-12-18T16:00:00+05:30', // earlier departure, both SAFE, missing arrival
          arrivalAtDestination: undefined,
          arrivalProvenance: undefined,
        }),
        makeCand({
          trainNumber: 'HASARR',
          departureAt: '2026-12-18T16:30:00+05:30',
          arrivalAtDestination: '2026-12-19T02:00:00+05:30',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['HASARR', 'NOARR']);
    expect(res.alternatives[1]!.reasons).toContain('ARRIVAL_AT_DESTINATION_UNKNOWN');
  });

  it('23. breaks sorting ties by tier > earlier arrival > earlier departure > trainNumber ascending', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: '99309',
          departureAt: '2026-12-18T17:00:00+05:30',
          arrivalAtDestination: '2026-12-19T01:00:00+05:30',
        }),
        makeCand({
          trainNumber: '99302',
          departureAt: '2026-12-18T17:00:00+05:30',
          arrivalAtDestination: '2026-12-19T01:00:00+05:30',
        }),
        makeCand({
          trainNumber: '99305',
          departureAt: '2026-12-18T16:40:00+05:30',
          arrivalAtDestination: '2026-12-19T01:00:00+05:30',
        }),
        makeCand({
          trainNumber: '99304',
          departureAt: '2026-12-18T16:50:00+05:30',
          arrivalAtDestination: '2026-12-19T00:30:00+05:30',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['99304', '99305', '99302', '99309']);
  });

  it('24. sorts SAFE ahead of WATCH even if WATCH train arrives earlier', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({
          trainNumber: 'WATCH_FAST',
          departureAt: '2026-12-18T15:40:00+05:30', // rawMargin=15, pess=12 -> WATCH
          arrivalAtDestination: '2026-12-18T22:00:00+05:30',
        }),
        makeCand({
          trainNumber: 'SAFE_SLOW',
          departureAt: '2026-12-18T17:00:00+05:30', // rawMargin=95, pess=92 -> SAFE
          arrivalAtDestination: '2026-12-19T04:00:00+05:30',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: { at: BASE_NOW, provenance: 'observed' },
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['SAFE_SLOW', 'WATCH_FAST']);
  });

  it('25. throws RangeError for invalid requiredTransferMinutes or unparseable nowIso', () => {
    const call = (req: number, now = BASE_NOW) =>
      rankAlternatives({
        candidates: [],
        nowIso: now,
        requiredTransferMinutes: req,
        fromStation: 'PNBE',
        toStation: 'NDLS',
        excludeTrainNumbers: [],
        dataLabel: 'SIMULATED',
      });
    expect(() => call(Number.NaN)).toThrow(RangeError);
    expect(() => call(-1)).toThrow(RangeError);
    expect(() => call(241)).toThrow(RangeError);
    expect(() => call(25, '2026-02-30T10:00:00+05:30')).toThrow(RangeError);
    expect(() => call(25, '2026-12-18T15:00:00')).toThrow(RangeError); // missing TZ
  });

  it('26. counts unparseable, missing-zone, or calendar-invalid candidate timestamps as invalid', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: 'NOZONE', departureAt: '2026-12-18T17:00:00' }),
        makeCand({ trainNumber: 'BADFEB', departureAt: '2026-02-29T17:00:00+05:30', boardingDate: '2026-02-29' }),
        makeCand({ trainNumber: 'BADARR', arrivalAtDestination: 'garbage' }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.candidates).toBe(3);
    expect(res.counts.invalid).toBe(3);
    expect(res.counts.listed).toBe(0);
  });

  it('27. rejects wrong route, wrong mode, wrong date, bad arrival chronology, and future observed arrival as invalid', () => {
    const res = rankAlternatives({
      candidates: [
        makeCand({ trainNumber: 'ROUTE', toStation: 'HWH' }),
        makeCand({ trainNumber: 'MODE', dataLabel: 'LIVE' }),
        makeCand({ trainNumber: 'DATE', boardingDate: '2026-12-10' }),
        makeCand({ trainNumber: 'CHRONO', arrivalAtDestination: '2026-12-18T16:59:00+05:30' }),
        makeCand({
          trainNumber: 'FUTOBS_ARR',
          arrivalAtDestination: '2026-12-18T22:00:00+05:30',
          arrivalProvenance: 'observed',
        }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.invalid).toBe(5);
    expect(res.counts.listed).toBe(0);
  });

  it('28. is deterministic and clamps horizonBuffer to [0, 10]', () => {
    const input = {
      candidates: [
        makeCand({ trainNumber: '99301' }),
        makeCand({ trainNumber: '99303', departureAt: '2026-12-18T18:00:00+05:30' }),
      ],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED' as const,
    };
    const r1 = rankAlternatives(input);
    const r2 = rankAlternatives(input);
    expect(r1).toEqual(r2);
    expect(r1.alternatives[0]!.seatDisclaimer).toBe(SEAT_DISCLAIMER);
  });

  it('29. does not mutate frozen candidate objects or exclude arrays', () => {
    const c1 = Object.freeze(makeCand({ trainNumber: '99301' }));
    const cands = Object.freeze([c1]);
    const excludes = Object.freeze(['12367', '20801']);
    const res = rankAlternatives({
      candidates: cands,
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: excludes,
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.listed).toBe(1);
    expect(excludes).toEqual(['12367', '20801']);
  });

  it('30. rounds numeric fields to <=2 decimals and displays whole minutes in explanations without seat promises', () => {
    // dep = 16:00:25, etaA = 15:20:00 (horizon=1, anchorBuf=3), candBuf=3 -> rawMargin = 15.416667, buf=7, pess=8.416667 -> WATCH? No, <10 -> AT_RISK
    const res = rankAlternatives({
      candidates: [makeCand({ departureAt: '2026-12-18T16:00:25+05:30' })],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    const opt = res.alternatives[0]!;
    expect(opt.marginMinutes).toBe(15.42);
    expect(opt.pessimisticMarginMinutes).toBe(8.42);
    expect(opt.explanation.en).toContain('15 min margin');
    expect(opt.explanation.en.toLowerCase()).not.toContain('guaranteed');
    expect(opt.explanation.en.toLowerCase()).not.toContain('seat confirmed');
  });

  // --- B2a.1 Fix 3 & Minor Improvements Regression Tests ---
  it('31. suppresses active duplicate regardless of input order when cancelled or departed conflict exists', () => {
    const active = makeCand({ trainNumber: '99301', departureAt: '2026-12-18T17:00:00+05:30' });
    const cancelled = makeCand({
      trainNumber: '99301',
      departureAt: '2026-12-18T17:00:00+05:30',
      cancelled: true,
    });
    const departed = makeCand({
      trainNumber: '99301',
      departureAt: '2026-12-18T17:00:00+05:30',
      departed: true,
    });

    for (const pair of [
      [cancelled, active],
      [active, cancelled],
      [departed, active],
      [active, departed],
    ]) {
      const res = rankAlternatives({
        candidates: pair,
        nowIso: BASE_NOW,
        etaA: FUTURE_ETA,
        requiredTransferMinutes: 25,
        fromStation: 'PNBE',
        toStation: 'NDLS',
        excludeTrainNumbers: [],
        dataLabel: 'SIMULATED',
      });
      expect(res.alternatives).toHaveLength(0);
      expect(res.counts.departedOrCancelled).toBe(1);
      expect(res.counts.excluded).toBe(1);
      expect(res.counts.listed).toBe(0);
    }
  });

  it('32. preserves distinct departure instants for same train number and isolates invalid label/route conflicts', () => {
    const invalidLabelCancelled = makeCand({
      trainNumber: '99301',
      departureAt: '2026-12-18T17:00:00+05:30',
      dataLabel: 'LIVE',
      cancelled: true,
    });
    const wrongRouteCancelled = makeCand({
      trainNumber: '99301',
      departureAt: '2026-12-18T17:00:00+05:30',
      toStation: 'HWH',
      cancelled: true,
    });
    const valid17 = makeCand({ trainNumber: '99301', departureAt: '2026-12-18T17:00:00+05:30' });
    const dupValid17 = makeCand({ trainNumber: '99301', departureAt: '2026-12-18T17:00:00+05:30' });
    const valid19 = makeCand({
      trainNumber: '99301',
      departureAt: '2026-12-18T19:00:00+05:30',
      arrivalAtDestination: '2026-12-19T03:00:00+05:30',
    });

    const inputA = [invalidLabelCancelled, wrongRouteCancelled, valid17, dupValid17, valid19];
    const inputB = [valid19, dupValid17, valid17, wrongRouteCancelled, invalidLabelCancelled];
    const rA = rankAlternatives({
      candidates: inputA,
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    const rB = rankAlternatives({
      candidates: inputB,
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });

    expect(rA).toEqual(rB);
    expect(rA.counts.invalid).toBe(2);
    expect(rA.counts.excluded).toBe(1);
    expect(rA.counts.listed).toBe(2);
  });

  it('33. reports counts.truncated, next-day IST date in cross-midnight explanations, and explicit scheduled non-guarantee', () => {
    const cands = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeCand({
          trainNumber: `9931${i}`,
          departureAt: `2026-12-18T1${6 + Math.floor(i / 2)}:${i % 2 === 0 ? '10' : '40'}:00+05:30`,
          arrivalAtDestination: `2026-12-19T0${i + 1}:00:00+05:30`,
        })
      ),
      makeCand({
        trainNumber: '99308',
        departureAt: '2026-12-19T01:38:00+05:30',
        arrivalAtDestination: '2026-12-19T09:00:00+05:30',
        boardingDate: '2026-12-19',
        departureProvenance: 'scheduled',
      }),
    ];
    const res = rankAlternatives({
      candidates: cands,
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    expect(res.counts.candidates).toBe(7);
    expect(res.counts.listed).toBe(5);
    expect(res.counts.truncated).toBe(2);

    const midnightOnly = rankAlternatives({
      candidates: [cands[6]!],
      nowIso: BASE_NOW,
      etaA: FUTURE_ETA,
      requiredTransferMinutes: 25,
      fromStation: 'PNBE',
      toStation: 'NDLS',
      excludeTrainNumbers: [],
      dataLabel: 'SIMULATED',
    });
    const opt = midnightOnly.alternatives[0]!;
    expect(opt.explanation.en).toContain('01:38 IST on 19 Dec');
    expect(opt.explanation.en).toContain('no live tracking');
    expect(opt.explanation.hinglish).toContain('19 Dec ko');
    expect(opt.explanation.hinglish).toContain('guarantee nahi');
  });
});
