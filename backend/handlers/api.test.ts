import { describe, expect, it } from 'vitest';
import type { TrainSnapshot } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { createApiHandler } from './api';

describe('backend/handlers/api (InMemoryRepo)', () => {
  it('creates a journey, hashes token, and returns evaluated risk with naive comparison', async () => {
    const repos = createInMemoryRepos();
    const snapA: TrainSnapshot = {
      trainNumber: '12367',
      startDate: '2026-12-10',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: '2026-12-10T16:48:00+05:30',
          arrival: { at: '2026-12-10T17:27:48+05:30', provenance: 'observed' },
        },
      ],
      sourceUpdatedAt: '2026-12-10T17:28:00+05:30',
      fetchedAt: '2026-12-10T17:28:05+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    };
    const snapB: TrainSnapshot = {
      trainNumber: '20801',
      startDate: '2026-12-10',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: '2026-12-10T17:30:00+05:30',
          departure: { at: '2026-12-10T18:08:43+05:30', provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt: '2026-12-10T17:28:00+05:30',
      fetchedAt: '2026-12-10T17:28:05+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    };
    const futureTtl = Math.floor(Date.now() / 1000) + 3600;
    await repos.snapshots.put(snapA, futureTtl);
    await repos.snapshots.put(snapB, futureTtl);

    const handler = createApiHandler({
      repos,
      nowIso: () => '2026-12-10T17:28:00+05:30',
      allowLocalRecordedFallback: false,
      allowSimulatedFallback: true,
    });

    // POST /journeys (including whitespace/tab sanitisation test)
    const createRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: ' 12367\t',
        trainADate: '2026-12-10 ',
        trainBNumber: '20801',
        trainBDate: '2026-12-10',
        interchangeStation: ' pnbe ',
        profilePreset: 'luggage',
        language: 'hinglish',
      }),
    });

    expect(createRes.statusCode).toBe(201);
    const created = JSON.parse(createRes.body) as {
      journeyId: string;
      token: string;
      telegramDeepLink: string;
      journey: { requiredTransferMinutes: number; interchangeStation: string; tokenHash?: string };
    };
    expect(created.journeyId).toMatch(/^jrn_/);
    expect(created.token).toHaveLength(48);
    expect(created.journey.tokenHash).toBeUndefined();
    expect(created.journey.requiredTransferMinutes).toBe(25);
    expect(created.journey.interchangeStation).toBe('PNBE');

    // Stored journey holds hash, not raw token
    const stored = await repos.journeys.getById(created.journeyId);
    expect(stored?.tokenHash).toBeDefined();
    expect(stored?.tokenHash).not.toBe(created.token);

    // GET /journeys/:id/risk
    const riskRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/risk`,
    });
    expect(riskRes.statusCode).toBe(200);
    const riskBody = JSON.parse(riskRes.body) as {
      evaluation: { level: string; naiveLevel: string; dataLabel: string };
      explanation: { en: string; hinglish: string };
    };
    expect(riskBody.evaluation.level).toBe('WATCH');
    expect(riskBody.evaluation.naiveLevel).toBe('CRITICAL');
    expect(riskBody.evaluation.dataLabel).toBe('SIMULATED');
    expect(riskBody.explanation.en).toContain('40 min 55 s');
  });

  it('returns UNKNOWN (never SAFE) when snapshots are absent in memory', async () => {
    const repos = createInMemoryRepos();
    const handler = createApiHandler({
      repos,
      nowIso: () => '2026-12-10T17:28:00+05:30',
      allowLocalRecordedFallback: false,
      allowSimulatedFallback: true,
    });

    const createRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-10',
        trainBNumber: '20801',
        trainBDate: '2026-12-10',
        interchangeStation: 'PNBE',
      }),
    });
    const { journeyId } = JSON.parse(createRes.body) as { journeyId: string };

    const riskRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${journeyId}/risk`,
    });
    expect(riskRes.statusCode).toBe(200);
    const riskBody = JSON.parse(riskRes.body) as { evaluation: { level: string } };
    expect(riskBody.evaluation.level).toBe('UNKNOWN');
  });

  it('returns 400 on invalid input and 404 for unknown journey ID', async () => {
    const handler = createApiHandler({ repos: createInMemoryRepos() });

    const badRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({ trainANumber: '12367', trainADate: 'bad-date' }),
    });
    expect(badRes.statusCode).toBe(400);

    const notFound = await handler({
      httpMethod: 'GET',
      path: '/journeys/jrn_missing/risk',
    });
    expect(notFound.statusCode).toBe(404);
  });
});
