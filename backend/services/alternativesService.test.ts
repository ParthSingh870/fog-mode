import { describe, expect, it, vi } from 'vitest';
import { SEAT_DISCLAIMER } from '../../shared/engine';
import type { DataLabel, Journey, JourneyStatus, TrainSnapshot } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import {
  AlternativesBudgetProtectedError,
  AlternativesUpstreamError,
  SimulatedAlternativesProvider,
  type AlternativesProvider,
} from './alternativesProviders';
import {
  evaluateAlternativesEligibility,
  getJourneyAlternatives,
} from './alternativesService';

function makeJourney(overrides: Partial<Journey> = {}): Journey {
  return {
    journeyId: 'jrn_alt_test_1',
    tokenHash: 'secret_hash_must_never_leak',
    trainANumber: '99201',
    trainADate: '2026-12-18',
    trainBNumber: '99202',
    trainBDate: '2026-12-18',
    interchangeStation: 'PNBE',
    destinationStation: 'NDLS',
    requiredTransferMinutes: 25,
    profilePreset: 'luggage',
    language: 'en',
    dataMode: 'SIMULATED',
    telegramChatId: '99887766_must_never_leak',
    status: 'ACTIVE',
    nextCheckAt: '2026-12-18T15:15:00+05:30',
    alertState: {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '',
      reminders: 0,
    },
    createdAt: '2026-12-18T13:45:00+05:30',
    updatedAt: '2026-12-18T15:15:00+05:30',
    lastCheckedAt: '2026-12-18T15:15:00+05:30',
    ...overrides,
  };
}

async function seedSimRiskSnapshots(repos: ReturnType<typeof createInMemoryRepos>, nowIso: string) {
  const epoch = Math.floor(Date.parse(nowIso) / 1000);
  const ttl = epoch + 3600;
  const snapA: TrainSnapshot = {
    trainNumber: '99201',
    startDate: '2026-12-18',
    sourceUpdatedAt: nowIso,
    fetchedAt: nowIso,
    label: 'SIMULATED',
    source: 'simulated',
    calls: [
      {
        stationCode: 'PNBE',
        scheduledArrival: '2026-12-18T14:45:00+05:30',
        arrival: { at: '2026-12-18T15:32:00+05:30', provenance: 'predicted' },
      },
    ],
  };
  const snapB: TrainSnapshot = {
    trainNumber: '99202',
    startDate: '2026-12-18',
    sourceUpdatedAt: nowIso,
    fetchedAt: nowIso,
    label: 'SIMULATED',
    source: 'simulated',
    calls: [
      {
        stationCode: 'PNBE',
        scheduledDeparture: '2026-12-18T15:55:00+05:30',
        departure: { at: '2026-12-18T15:55:00+05:30', provenance: 'predicted' },
      },
    ],
  };
  await repos.snapshots.put(snapA, ttl, epoch);
  await repos.snapshots.put(snapB, ttl, epoch);
}

describe('backend/services/alternativesService', () => {
  const NOW_ISO = '2026-12-18T15:15:00+05:30';

  it('evaluates eligibility for ACTIVE, STOPPED, STOPPED_BY_USER, COMPLETED_OUTCOME_UNKNOWN, and RESOLVED_MADE', () => {
    expect(evaluateAlternativesEligibility(makeJourney({ status: 'ACTIVE' }), NOW_ISO, 'demo')).toEqual({
      eligible: true,
    });
    expect(
      evaluateAlternativesEligibility(makeJourney({ status: 'STOPPED_BY_USER' }), NOW_ISO, 'demo')
    ).toEqual({ eligible: false, reasonCode: 'STOPPED_BY_USER' });
    expect(
      evaluateAlternativesEligibility(makeJourney({ status: 'STOPPED' }), NOW_ISO, 'demo')
    ).toEqual({ eligible: false, reasonCode: 'STOPPED_BY_USER' });
    expect(
      evaluateAlternativesEligibility(
        makeJourney({ status: 'COMPLETED_OUTCOME_UNKNOWN' }),
        NOW_ISO,
        'demo'
      )
    ).toEqual({ eligible: false, reasonCode: 'COMPLETED_OUTCOME_UNKNOWN' });
    expect(
      evaluateAlternativesEligibility(makeJourney({ status: 'RESOLVED_MADE' }), NOW_ISO, 'demo')
    ).toEqual({ eligible: false, reasonCode: 'CONNECTION_ALREADY_MADE' });
  });

  it('enforces exact 180-minute terminal window for RESOLVED_MISSED_CONFIRMED without resetting on metadata edits', () => {
    const closedAt = '2026-12-18T15:00:00+05:30';
    const missedJourney = makeJourney({
      status: 'RESOLVED_MISSED_CONFIRMED',
      lastCheckedAt: closedAt,
      updatedAt: '2026-12-18T18:10:00+05:30', // later metadata edit must NOT reset window
    });
    expect(
      evaluateAlternativesEligibility(missedJourney, '2026-12-18T18:00:00+05:30', 'demo')
    ).toEqual({ eligible: true });
    expect(
      evaluateAlternativesEligibility(missedJourney, '2026-12-18T18:00:01+05:30', 'demo')
    ).toEqual({ eligible: false, reasonCode: 'TERMINAL_WINDOW_EXPIRED' });

    const missedSimple = makeJourney({ status: 'RESOLVED_MISSED', lastCheckedAt: closedAt });
    expect(
      evaluateAlternativesEligibility(missedSimple, '2026-12-18T17:59:00+05:30', 'demo')
    ).toEqual({ eligible: false, reasonCode: 'UNSUPPORTED_LEGACY_STATUS' });

    const unknownStatus = makeJourney({
      status: 'UNKNOWN_FUTURE_STATUS' as JourneyStatus,
      lastCheckedAt: closedAt,
    });
    expect(
      evaluateAlternativesEligibility(unknownStatus, '2026-12-18T17:59:00+05:30', 'demo')
    ).toEqual({ eligible: false, reasonCode: 'UNSUPPORTED_LEGACY_STATUS' });
  });

  it('returns NOT_ELIGIBLE (UNSUPPORTED_LEGACY_STATUS) with generic message and zero provider calls for legacy RESOLVED_MISSED', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ status: 'RESOLVED_MISSED', lastCheckedAt: NOW_ISO });
    await repos.journeys.create(journey);

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('NOT_ELIGIBLE');
    expect(res.reasonCode).toBe('UNSUPPORTED_LEGACY_STATUS');
    expect(res.message.en).toBe(
      'Alternative train recommendations are not available for this journey right now.'
    );
    expect(res.message.hinglish).toBe(
      'Abhi is journey ke liye alternative train sujhav uplabdh nahi hain.'
    );
  });

  it('rejects commitTickEvaluation on RESOLVED_MISSED_CONFIRMED journeys in InMemoryRepo without modifying lastCheckedAt', async () => {
    const repos = createInMemoryRepos();
    const closedAt = '2026-12-18T15:00:00+05:30';
    const closedJourney = makeJourney({
      status: 'RESOLVED_MISSED_CONFIRMED',
      lastCheckedAt: closedAt,
      updatedAt: closedAt,
      leaseOwner: 'worker-1',
      leaseToken: 'stale-or-active-token',
      leaseExpiresAt: '2026-12-18T15:05:00.000Z',
    });
    await repos.journeys.create(closedJourney);

    const commitRes = await repos.journeys.commitTickEvaluation({
      journeyId: closedJourney.journeyId,
      leaseToken: 'stale-or-active-token',
      commitNowIso: '2026-12-18T15:01:00+05:30',
      updates: {
        alertState: closedJourney.alertState,
        lastRisk: {
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
          reasons: ['MISSED_CONFIRMED'],
          dataLabel: 'SIMULATED',
          evaluatedAt: '2026-12-18T15:01:00+05:30',
          stale: false,
        },
        lastCheckedAt: '2026-12-18T15:01:00+05:30',
        lastProcessedTickId: 'tick_2026-12-18T09:31',
        lastTickScheduledAt: '2026-12-18T09:31:00.000Z',
        nextCheckAt: '2026-12-18T15:06:00+05:30',
        updatedAt: '2026-12-18T15:01:00+05:30',
      },
      riskEntry: {
        journeyId: closedJourney.journeyId,
        evaluatedAt: '2026-12-18T15:01:00+05:30',
        evaluation: {
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
          reasons: ['MISSED_CONFIRMED'],
          dataLabel: 'SIMULATED',
          evaluatedAt: '2026-12-18T15:01:00+05:30',
          stale: false,
        },
        decisionReason: 'TEST',
        notified: false,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse('2026-12-18T15:01:00+05:30') / 1000) + 3600,
      tickId: 'tick_2026-12-18T09:31',
      tickScheduledAtIso: '2026-12-18T09:31:00.000Z',
      tickTtlEpochSeconds: Math.floor(Date.parse('2026-12-18T15:01:00+05:30') / 1000) + 3600,
    });

    expect(commitRes.committed).toBe(false);
    const reloaded = await repos.journeys.getById(closedJourney.journeyId);
    expect(reloaded?.lastCheckedAt).toBe(closedAt);
  });

  it('returns UPSTREAM_UNAVAILABLE with zero provider calls when risk snapshot is stale', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    const staleSrc = '2026-12-18T14:00:00+05:30'; // 75 min stale vs NOW_ISO 15:15
    const epoch = Math.floor(Date.parse(NOW_ISO) / 1000);
    await repos.snapshots.put(
      {
        trainNumber: '99201',
        startDate: '2026-12-18',
        sourceUpdatedAt: staleSrc,
        fetchedAt: NOW_ISO,
        label: 'SIMULATED',
        source: 'simulated',
        calls: [
          {
            stationCode: 'PNBE',
            arrival: { at: '2026-12-18T15:32:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      epoch + 3600,
      epoch
    );
    await repos.snapshots.put(
      {
        trainNumber: '99202',
        startDate: '2026-12-18',
        sourceUpdatedAt: staleSrc,
        fetchedAt: NOW_ISO,
        label: 'SIMULATED',
        source: 'simulated',
        calls: [
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-18T15:55:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      epoch + 3600,
      epoch
    );

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.reasonCode).toBe('STALE_DATA');
  });

  it('activates trusted RECORDED retrospective mode automatically and labels both languages', async () => {
    const repos = createInMemoryRepos();
    const recJourney = makeJourney({
      trainANumber: '99001',
      trainADate: '2026-12-10',
      trainBNumber: '99002',
      trainBDate: '2026-12-10',
      dataMode: 'RECORDED',
      requiredTransferMinutes: 25,
    });
    await repos.journeys.create(recJourney);
    const epoch = Math.floor(Date.parse(NOW_ISO) / 1000);
    await repos.snapshots.put(
      {
        trainNumber: '99001',
        startDate: '2026-12-10',
        sourceUpdatedAt: '2026-12-10T18:10:00+05:30',
        fetchedAt: '2026-12-10T18:10:00+05:30',
        label: 'RECORDED',
        source: 'recorded',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-10T16:48:00+05:30',
            arrival: { at: '2026-12-10T17:27:48+05:30', provenance: 'observed' },
          },
        ],
      },
      epoch + 86400,
      epoch
    );
    await repos.snapshots.put(
      {
        trainNumber: '99002',
        startDate: '2026-12-10',
        sourceUpdatedAt: '2026-12-10T18:10:00+05:30',
        fetchedAt: '2026-12-10T18:10:00+05:30',
        label: 'RECORDED',
        source: 'recorded',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-10T17:30:00+05:30',
            departure: { at: '2026-12-10T18:08:43+05:30', provenance: 'observed' },
          },
        ],
      },
      epoch + 86400,
      epoch
    );

    const res = await getJourneyAlternatives(recJourney, repos, {
      nowIso: NOW_ISO,
      allowLocalRecordedFallback: true,
      alternativesProviders: {
        RECORDED: {
          label: 'RECORDED',
          fetchCandidates: async () => ({
            fetchedAt: '2026-12-10T18:10:00+05:30',
            upstreamRequests: 0,
            candidates: [
              {
                trainNumber: '99009',
                trainName: 'SYN TEJAS',
                departureAt: '2026-12-10T19:37:50+05:30',
                departureProvenance: 'observed',
                arrivalAtDestination: '2026-12-11T07:40:00+05:30',
                arrivalProvenance: 'observed',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-10',
                dataLabel: 'RECORDED',
              },
            ],
          }),
        },
      },
    });

    expect(res.availability).toBe('OK');
    expect(res.retrospective).toBe(true);
    expect(res.dataLabel).toBe('RECORDED');
    expect(res.evaluatedAt).toBe('2026-12-10T17:27:48+05:30');
    expect(res.message.en).toContain('Historical RECORDED');
    expect(res.message.hinglish).toContain('Purana RECORDED');
    expect(res.alternatives[0]!.marginMinutes).toBe(105.03);
    expect(res.alternatives[0]!.marginTier).toBe('SAFE');
  });

  it('computes cacheAgeSeconds from provider fetchedAt and maps unknown errors safely', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    await seedSimRiskSnapshots(repos, NOW_ISO);

    const simCands = (
      await new SimulatedAlternativesProvider().fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      })
    ).candidates;

    const ageRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            candidates: simCands,
            fetchedAt: '2026-12-18T15:10:00+05:30', // 300s before 15:15
            upstreamRequests: 0,
          }),
        },
      },
    });
    expect(ageRes.availability).toBe('OK');
    expect(ageRes.fetchedAt).toBe('2026-12-18T15:10:00+05:30');
    expect(ageRes.cachedAt).toBe('2026-12-18T15:10:00+05:30');
    expect(ageRes.cacheAgeSeconds).toBe(300);

    const genericErrRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => {
            throw new Error('secret token in stack');
          },
        },
      },
    });
    expect(genericErrRes.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(genericErrRes.reasonCode).toBe('UPSTREAM_UNAVAILABLE');
    expect(genericErrRes.message.en).not.toContain('secret token');
  });

  it('rejects non-LIVE journeys in prod profile with DATA_MODE_NOT_ALLOWED and zero provider calls', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ dataMode: 'SIMULATED' });
    await repos.journeys.create(journey);

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      profile: 'prod',
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('NOT_ELIGIBLE');
    expect(res.reasonCode).toBe('DATA_MODE_NOT_ALLOWED');
    expect(res.alternatives).toEqual([]);
  });

  it('returns NO_DESTINATION (DESTINATION_MISSING) with zero provider calls and never assumes NDLS', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ destinationStation: undefined });
    await repos.journeys.create(journey);

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('NO_DESTINATION');
    expect(res.reasonCode).toBe('DESTINATION_MISSING');
    expect(res.seatDisclaimer).toBe(SEAT_DISCLAIMER);
  });

  it('returns NO_DESTINATION (DESTINATION_EQUALS_INTERCHANGE) with zero provider calls', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ destinationStation: 'PNBE' });
    await repos.journeys.create(journey);

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('NO_DESTINATION');
    expect(res.reasonCode).toBe('DESTINATION_EQUALS_INTERCHANGE');
  });

  it('returns UPSTREAM_UNAVAILABLE (LIVE_ALTERNATIVES_NOT_ENABLED) for LIVE journey without fallback to SIMULATED/RECORDED', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ dataMode: 'LIVE' });
    await repos.journeys.create(journey);

    const simSpy = vi.fn();
    const recSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: simSpy },
        RECORDED: { label: 'RECORDED', fetchCandidates: recSpy },
      },
    });

    expect(simSpy).not.toHaveBeenCalled();
    expect(recSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.reasonCode).toBe('LIVE_ALTERNATIVES_NOT_ENABLED');
    expect(res.dataLabel).toBe('LIVE');
  });

  it('returns unavailable with zero provider calls when risk evaluation is UNKNOWN or stale', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey); // no snapshots -> UNKNOWN (MISSING_ARRIVAL_A)

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.reasonCode).toBe('MISSING_ARRIVAL_A');
    expect(res.message.en.toLowerCase()).not.toContain('safe');
  });

  it('returns unavailable with zero provider calls when predicted etaA is already overdue (unconfirmed)', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    // etaA predicted at 15:05 while now is 15:15 -> unconfirmed overdue ETA
    const epoch = Math.floor(Date.parse(NOW_ISO) / 1000);
    await repos.snapshots.put(
      {
        trainNumber: '99201',
        startDate: '2026-12-18',
        sourceUpdatedAt: NOW_ISO,
        fetchedAt: NOW_ISO,
        label: 'SIMULATED',
        source: 'simulated',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-18T14:45:00+05:30',
            arrival: { at: '2026-12-18T15:05:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      epoch + 3600,
      epoch
    );
    await repos.snapshots.put(
      {
        trainNumber: '99202',
        startDate: '2026-12-18',
        sourceUpdatedAt: NOW_ISO,
        fetchedAt: NOW_ISO,
        label: 'SIMULATED',
        source: 'simulated',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-18T15:55:00+05:30',
            departure: { at: '2026-12-18T15:55:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      epoch + 3600,
      epoch
    );

    const fetchSpy = vi.fn();
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: { label: 'SIMULATED', fetchCandidates: fetchSpy },
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.reasonCode).toBe('UNCONFIRMED_OVERDUE_ETA');
  });

  it('maps AlternativesBudgetProtectedError -> BUDGET_PROTECTED and AlternativesUpstreamError -> UPSTREAM_UNAVAILABLE', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    await seedSimRiskSnapshots(repos, NOW_ISO);

    const budgetRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => {
            throw new AlternativesBudgetProtectedError();
          },
        },
      },
    });
    expect(budgetRes.availability).toBe('BUDGET_PROTECTED');
    expect(budgetRes.reasonCode).toBe('BUDGET_PROTECTED');

    const upRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => {
            throw new AlternativesUpstreamError('secret internal error detail');
          },
        },
      },
    });
    expect(upRes.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(upRes.message.en).not.toContain('secret internal error detail');
  });

  it('distinguishes NO_TRAINS_FOUND (0 candidates) from NO_FEASIBLE_OPTIONS (invalid-only or infeasible candidates)', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    await seedSimRiskSnapshots(repos, NOW_ISO);

    const emptyRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            candidates: [],
            fetchedAt: NOW_ISO,
            upstreamRequests: 0,
          }),
        },
      },
    });
    expect(emptyRes.availability).toBe('NO_TRAINS_FOUND');
    expect(emptyRes.counts?.candidates).toBe(0);

    const invalidOnlyRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            candidates: [
              {
                trainNumber: '99399',
                departureAt: 'invalid-date',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
            ],
            fetchedAt: NOW_ISO,
            upstreamRequests: 0,
          }),
        },
      },
    });
    expect(invalidOnlyRes.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(invalidOnlyRes.reasonCode).toBe('INVALID_PROVIDER_DATA');
    expect(invalidOnlyRes.counts?.invalid).toBe(1);
    expect(invalidOnlyRes.message.en.toLowerCase()).toContain('malformed');
    expect(invalidOnlyRes.message.hinglish.toLowerCase()).toContain('galat');

    // Genuine infeasibility (structurally valid trains, all departed/infeasible) stays NO_FEASIBLE_OPTIONS
    const infeasibleOnlyRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            candidates: [
              {
                trainNumber: '99398',
                departureAt: '2026-12-18T15:30:00+05:30', // < earliest 15:57 (rawMargin = -27)
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
            ],
            fetchedAt: NOW_ISO,
            upstreamRequests: 0,
          }),
        },
      },
    });
    expect(infeasibleOnlyRes.availability).toBe('NO_FEASIBLE_OPTIONS');
    expect(infeasibleOnlyRes.counts?.infeasible).toBe(1);

    // Mixed invalid + valid feasible -> OK with only validated candidates
    const mixedRes = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            candidates: [
              {
                trainNumber: '99399',
                departureAt: 'invalid-date',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
              {
                trainNumber: '99301',
                trainName: 'SIM Backup',
                departureAt: '2026-12-18T16:30:00+05:30',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
            ],
            fetchedAt: NOW_ISO,
            upstreamRequests: 0,
          }),
        },
      },
    });
    expect(mixedRes.availability).toBe('OK');
    expect(mixedRes.counts?.invalid).toBe(1);
    expect(mixedRes.counts?.listed).toBe(1);
  });

  it('returns OK with cachedAt alias, strictly read-only repo state, and zero token/chatId leaks', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney();
    await repos.journeys.create(journey);
    await seedSimRiskSnapshots(repos, NOW_ISO);

    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: new SimulatedAlternativesProvider(),
      },
    });

    expect(res.availability).toBe('OK');
    expect(res.dataLabel).toBe('SIMULATED');
    expect(res.retrospective).toBe(false);
    expect(res.fetchedAt).toBe(NOW_ISO);
    expect(res.cachedAt).toBe(res.fetchedAt);
    expect(res.cacheAgeSeconds).toBe(0);
    expect(res.alternatives.length).toBeGreaterThan(0);
    expect(res.alternatives.every((a) => a.dataLabel === 'SIMULATED')).toBe(true);
    expect(res.seatDisclaimer).toBe(SEAT_DISCLAIMER);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('secret_hash_must_never_leak');
    expect(serialized).not.toContain('99887766_must_never_leak');
    expect(serialized).not.toContain('tokenHash');
    expect(serialized).not.toContain('telegramChatId');

    // Read-only invariant: risk history, notifications, ack, budget remain untouched
    expect(await repos.risks.listByJourney(journey.journeyId)).toEqual([]);
    expect(await repos.notifications.listByJourney(journey.journeyId)).toEqual([]);
    expect(await repos.ack.get(journey.journeyId)).toBeNull();
    expect((await repos.budget.get('2026-12-14')).used).toBe(0);
    expect((await repos.budget.get('2026-12-14')).internalUsed).toBe(0);
  });

  it('forbids trusting user-supplied retrospective or mixed labels (DATA_MODE_MISMATCH rejected)', async () => {
    const repos = createInMemoryRepos();
    const journey = makeJourney({ dataMode: 'RECORDED' });
    await repos.journeys.create(journey);

    // Wrong provider label returned by getJourneyRisk fallback blocked
    const mismatchProvider: AlternativesProvider = {
      label: 'SIMULATED',
      fetchCandidates: async () => ({
        candidates: [],
        fetchedAt: NOW_ISO,
        upstreamRequests: 0,
      }),
    };
    const res = await getJourneyAlternatives(journey, repos, {
      nowIso: NOW_ISO,
      allowLocalRecordedFallback: false,
      alternativesProviders: { RECORDED: mismatchProvider },
    });
    expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
  });

  // --- B2a.1 Fix 1: Strict Provider & Candidate Label Isolation ---
  it('enforces strict provider.label === journeyMode with valid fresh risk snapshots and zero calls on mismatches', async () => {
    const seedLabelSnapshots = async (
      repos: ReturnType<typeof createInMemoryRepos>,
      label: DataLabel
    ) => {
      const epoch = Math.floor(Date.parse(NOW_ISO) / 1000);
      const src = label === 'RECORDED' ? 'recorded' : label === 'LIVE' ? 'railradar' : 'simulated';
      await repos.snapshots.put(
        {
          trainNumber: '99201',
          startDate: '2026-12-18',
          sourceUpdatedAt: NOW_ISO,
          fetchedAt: NOW_ISO,
          label,
          source: src,
          calls: [
            {
              stationCode: 'PNBE',
              scheduledArrival: '2026-12-18T14:45:00+05:30',
              arrival: { at: '2026-12-18T15:32:00+05:30', provenance: 'predicted' },
            },
          ],
        },
        epoch + 3600,
        epoch
      );
      await repos.snapshots.put(
        {
          trainNumber: '99202',
          startDate: '2026-12-18',
          sourceUpdatedAt: NOW_ISO,
          fetchedAt: NOW_ISO,
          label,
          source: src,
          calls: [
            {
              stationCode: 'PNBE',
              scheduledDeparture: '2026-12-18T15:55:00+05:30',
              departure: { at: '2026-12-18T15:55:00+05:30', provenance: 'predicted' },
            },
          ],
        },
        epoch + 3600,
        epoch
      );
    };

    const mismatchCases: Array<{ journeyMode: DataLabel; providerLabel: DataLabel }> = [
      { journeyMode: 'SIMULATED', providerLabel: 'RECORDED' },
      { journeyMode: 'SIMULATED', providerLabel: 'LIVE' },
      { journeyMode: 'LIVE', providerLabel: 'SIMULATED' },
      { journeyMode: 'RECORDED', providerLabel: 'SIMULATED' },
    ];

    for (const c of mismatchCases) {
      const repos = createInMemoryRepos();
      const journey = makeJourney({ dataMode: c.journeyMode });
      await repos.journeys.create(journey);
      await seedLabelSnapshots(repos, c.journeyMode);

      const spy = vi.fn().mockResolvedValue({
        candidates: [],
        fetchedAt: NOW_ISO,
        upstreamRequests: 0,
      });
      const res = await getJourneyAlternatives(journey, repos, {
        nowIso: NOW_ISO,
        allowLocalRecordedFallback: c.journeyMode === 'RECORDED',
        alternativesProviders: {
          [c.journeyMode]: { label: c.providerLabel, fetchCandidates: spy },
        },
      });
      expect(spy).not.toHaveBeenCalled();
      expect(res.availability).toBe('UPSTREAM_UNAVAILABLE');
      expect(res.reasonCode).toBe('DATA_MODE_MISMATCH');
      expect(res.alternatives).toEqual([]);
    }

    // Matching provider succeeds cleanly; mismatched candidate label is rejected as INVALID_PROVIDER_DATA
    const repos = createInMemoryRepos();
    const simJourney = makeJourney({ dataMode: 'SIMULATED' });
    await repos.journeys.create(simJourney);
    await seedLabelSnapshots(repos, 'SIMULATED');

    const okRes = await getJourneyAlternatives(simJourney, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: { SIMULATED: new SimulatedAlternativesProvider() },
    });
    expect(okRes.availability).toBe('OK');

    const badCandRes = await getJourneyAlternatives(simJourney, repos, {
      nowIso: NOW_ISO,
      alternativesProviders: {
        SIMULATED: {
          label: 'SIMULATED',
          fetchCandidates: async () => ({
            fetchedAt: NOW_ISO,
            upstreamRequests: 0,
            candidates: [
              {
                trainNumber: '99301',
                departureAt: '2026-12-18T16:20:00+05:30',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'LIVE', // candidate label does not match SIMULATED
              },
            ],
          }),
        },
      },
    });
    expect(badCandRes.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(badCandRes.reasonCode).toBe('INVALID_PROVIDER_DATA');
    expect(badCandRes.counts?.invalid).toBe(1);
  });

  // --- B2a.1 Fix 5: Terminal Confirmed Missed Recovery After Snapshot Expiry ---
  it('allows RESOLVED_MISSED_CONFIRMED journeys to serve alternatives up to 180 min after closure when snapshots expire, while enforcing strict evidence & ACTIVE freshness gates', async () => {
    const closureIso = '2026-12-18T15:00:00+05:30';
    const observedArrA = '2026-12-18T14:55:00+05:30';
    const confirmedMissedRisk = {
      level: 'MISSED' as const,
      missedCertainty: 'CONFIRMED' as const,
      etaA: { at: observedArrA, provenance: 'observed' as const },
      etdB: { at: '2026-12-18T14:50:00+05:30', provenance: 'observed' as const },
      reasons: ['MISSED_CONFIRMED' as const],
      dataLabel: 'SIMULATED' as const,
      evaluatedAt: closureIso,
      stale: false,
    };

    const providerForTime = (clockIso: string): AlternativesProvider => ({
      label: 'SIMULATED',
      fetchCandidates: async () => ({
        fetchedAt: clockIso,
        upstreamRequests: 0,
        candidates: [
          {
            trainNumber: '99305',
            trainName: 'SIM Tejas Special',
            departureAt: '2026-12-18T22:30:00+05:30',
            departureProvenance: 'scheduled',
            arrivalAtDestination: '2026-12-19T06:15:00+05:30',
            arrivalProvenance: 'scheduled',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-18',
            dataLabel: 'SIMULATED',
          },
        ],
      }),
    });

    // Empty repos.snapshots (expired 300s TTL simulated!)
    const runMissedAt = async (
      checkNowIso: string,
      journeyOverrides: Partial<Journey> = {}
    ) => {
      const repos = createInMemoryRepos();
      const j = makeJourney({
        status: 'RESOLVED_MISSED_CONFIRMED',
        lastCheckedAt: closureIso,
        updatedAt: closureIso,
        lastRisk: confirmedMissedRisk,
        ...journeyOverrides,
      });
      await repos.journeys.create(j);
      const res = await getJourneyAlternatives(j, repos, {
        nowIso: checkNowIso,
        alternativesProviders: { SIMULATED: providerForTime(checkNowIso) },
      });
      return { res, repos, j };
    };

    // Eligible at +10 min, +120 min, and exact +180 min boundary with NOW anchor & TRAIN_A_ALREADY_ARRIVED
    for (const okClock of [
      '2026-12-18T15:10:00+05:30',
      '2026-12-18T17:00:00+05:30',
      '2026-12-18T18:00:00+05:30',
    ]) {
      const { res, repos, j } = await runMissedAt(okClock);
      expect(res.availability).toBe('OK');
      expect(res.basis?.anchor).toBe('NOW');
      expect(res.basis?.anchorAt).toBe(okClock);
      expect(res.basis?.warnings).toContain('TRAIN_A_ALREADY_ARRIVED');
      expect((await repos.journeys.getById(j.journeyId))?.status).toBe('RESOLVED_MISSED_CONFIRMED');
      expect(await repos.risks.listByJourney(j.journeyId)).toEqual([]);
      expect(await repos.notifications.listByJourney(j.journeyId)).toEqual([]);
      expect(await repos.ack.get(j.journeyId)).toBeNull();
    }

    // Expired at 180m + 1s
    const { res: expiredRes } = await runMissedAt('2026-12-18T18:00:01+05:30');
    expect(expiredRes.availability).toBe('NOT_ELIGIBLE');
    expect(expiredRes.reasonCode).toBe('TERMINAL_WINDOW_EXPIRED');

    // Missing observed evidence, predicted-only evidence, estimated missed, wrong label rejected
    const { res: missingEta } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      lastRisk: { ...confirmedMissedRisk, etaA: undefined },
    });
    expect(missingEta.availability).toBe('UPSTREAM_UNAVAILABLE');

    const { res: predOnly } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      lastRisk: {
        ...confirmedMissedRisk,
        etaA: { at: observedArrA, provenance: 'predicted' },
      },
    });
    expect(predOnly.availability).toBe('UPSTREAM_UNAVAILABLE');

    const { res: estimatedOnly } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      lastRisk: { ...confirmedMissedRisk, missedCertainty: 'ESTIMATED' },
    });
    expect(estimatedOnly.availability).toBe('UPSTREAM_UNAVAILABLE');

    const { res: wrongLabel } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      lastRisk: { ...confirmedMissedRisk, dataLabel: 'LIVE' },
    });
    expect(wrongLabel.availability).toBe('UPSTREAM_UNAVAILABLE');

    // STOPPED_BY_USER and COMPLETED_OUTCOME_UNKNOWN rejected
    const { res: stoppedRes } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      status: 'STOPPED_BY_USER',
    });
    expect(stoppedRes.availability).toBe('NOT_ELIGIBLE');

    const { res: unkRes } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      status: 'COMPLETED_OUTCOME_UNKNOWN',
    });
    expect(unkRes.availability).toBe('NOT_ELIGIBLE');

    // ACTIVE journey with expired snapshots and missing stored source freshness still enforces strict fail-closed freshness gates
    const { res: activeExpired } = await runMissedAt('2026-12-18T15:10:00+05:30', {
      status: 'ACTIVE',
    });
    expect(activeExpired.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(activeExpired.reasonCode).toBe('MISSING_SOURCE_FRESHNESS');
  });
});
