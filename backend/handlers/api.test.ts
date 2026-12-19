import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Journey, TrainSnapshot } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { getJourneyAlternatives } from '../services/alternativesService';
import { runMonitorTick } from '../services/monitorService';
import type { SnapshotCoordinator } from '../services/snapshotProviders';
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
        dataMode: 'SIMULATED',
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
      evaluation: {
        level: string;
        naiveLevel: string;
        dataLabel: string;
        connectionGapMinutes: number;
        timeUntilDepartureMinutes: number;
      };
      explanation: { en: string; hinglish: string };
    };
    expect(riskBody.evaluation.level).toBe('WATCH');
    expect(riskBody.evaluation.naiveLevel).toBe('CRITICAL');
    expect(riskBody.evaluation.dataLabel).toBe('SIMULATED');
    expect(riskBody.evaluation.connectionGapMinutes).toBeCloseTo(40 + 55 / 60, 4);
    expect(riskBody.evaluation.timeUntilDepartureMinutes).toBeCloseTo(40 + 43 / 60, 4);
    expect(riskBody.explanation.en).toContain('40 min 43 s');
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

  it('enforces strict dataMode isolation so LIVE/RECORDED/SIMULATED sources never mix or leak in prod (Fix E)', async () => {
    const repos = createInMemoryRepos();
    const ttl = Math.floor(Date.now() / 1000) + 3600;
    const nowIso = '2026-12-17T17:15:00+05:30';

    const simA: TrainSnapshot = {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T17:00:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    };
    const simB: TrainSnapshot = {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T18:10:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    };
    await repos.snapshots.put(simA, ttl);
    await repos.snapshots.put(simB, ttl);

    const handler = createApiHandler({ repos, nowIso: () => nowIso });

    // LIVE journey MUST NOT consume SIMULATED snapshots even when present in Dynamo/memory cache
    const liveCreate = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        dataMode: 'LIVE',
      }),
    });
    const { journeyId: liveId } = JSON.parse(liveCreate.body) as { journeyId: string };
    const liveRisk = await handler({ httpMethod: 'GET', path: `/journeys/${liveId}/risk` });
    const liveBody = JSON.parse(liveRisk.body) as { evaluation: { level: string; dataLabel: string } };
    expect(liveBody.evaluation.level).toBe('UNKNOWN');
    expect(liveBody.evaluation.dataLabel).toBe('LIVE');

    // Explicit SIMULATED journey uses SIMULATED snapshots cleanly
    const simCreate = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    const { journeyId: simId } = JSON.parse(simCreate.body) as { journeyId: string };
    const simRisk = await handler({ httpMethod: 'GET', path: `/journeys/${simId}/risk` });
    const simBody = JSON.parse(simRisk.body) as { evaluation: { level: string; dataLabel: string } };
    expect(simBody.evaluation.level).toBe('SAFE');
    expect(simBody.evaluation.dataLabel).toBe('SIMULATED');

    // Production profile blocks non-LIVE journeys with DATA_MODE_MISMATCH even if snapshots exist
    const prevProfile = process.env.FOGMODE_PROFILE;
    process.env.FOGMODE_PROFILE = 'prod';
    try {
      const prodBlocked = await handler({ httpMethod: 'GET', path: `/journeys/${simId}/risk` });
      const prodBody = JSON.parse(prodBlocked.body) as {
        evaluation: { level: string; reasons: string[] };
      };
      expect(prodBody.evaluation.level).toBe('UNKNOWN');
      expect(prodBody.evaluation.reasons).toContain('DATA_MODE_MISMATCH');
    } finally {
      if (prevProfile === undefined) delete process.env.FOGMODE_PROFILE;
      else process.env.FOGMODE_PROFILE = prevProfile;
    }
  });

  it('enforces header-only journey token auth and handles acknowledge, stop, and paginated redacted notifications', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-17T17:15:00+05:30';
    const handler = createApiHandler({ repos, nowIso: () => nowIso });

    const createRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    const { journeyId, token } = JSON.parse(createRes.body) as {
      journeyId: string;
      token: string;
    };

    // Missing / wrong / query-string token MUST return 401
    expect(
      (await handler({ httpMethod: 'GET', path: `/journeys/${journeyId}/notifications` })).statusCode
    ).toBe(401);
    expect(
      (
        await handler({
          httpMethod: 'GET',
          path: `/journeys/${journeyId}/notifications`,
          queryStringParameters: { token },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await handler({
          httpMethod: 'POST',
          path: `/journeys/${journeyId}/stop`,
          headers: { authorization: 'Bearer wrong-token' },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await handler({
          httpMethod: 'POST',
          path: `/journeys/${journeyId}/acknowledge`,
          headers: { 'X-Journey-Token': 'wrong-token' },
          body: JSON.stringify({ level: 'WATCH' }),
        })
      ).statusCode
    ).toBe(401);

    // Seed two outbox notifications + one dashboard notification for pagination & redaction tests
    await repos.notifications.claim({
      journeyId,
      level: 'WATCH',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:WATCH:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'SENT',
      channel: 'DASHBOARD',
      messageText: 'Watch notice',
      createdAt: '2026-12-17T17:10:00+05:30',
      sentAt: '2026-12-17T17:10:02+05:30',
      claimToken: 'secret-claim-token-must-be-redacted',
      retryCount: 0,
    });
    await repos.notifications.claim({
      journeyId,
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:2',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'SENT',
      channel: 'DASHBOARD',
      messageText: 'Critical notice',
      createdAt: '2026-12-17T17:12:00+05:30',
      sentAt: '2026-12-17T17:12:02+05:30',
      claimToken: 'secret-claim-token-2',
      retryCount: 0,
    });
    await repos.notifications.saveDashboardNotification({
      journeyId,
      notificationKey: 'ESCALATION:ep_1:CRITICAL:2',
      episode: 'ep_1',
      level: 'CRITICAL',
      alertKind: 'ESCALATION',
      messageText: 'Critical notice',
      availableAt: '2026-12-17T11:42:02.000Z',
      channel: 'DASHBOARD',
      externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A',
    });

    // Reject arbitrary unknown notificationKey or higher level before it occurred
    const badKey = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/acknowledge`,
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ notificationKey: 'NONEXISTENT_KEY' }),
    });
    expect(badKey.statusCode).toBe(400);

    // Valid acknowledge via X-Journey-Token stores SK=ACK separately without stopping journey
    const ackRes1 = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/acknowledge`,
      headers: { 'x-journey-token': token },
      body: JSON.stringify({ notificationKey: 'ESCALATION:ep_1:CRITICAL:2' }),
    });
    expect(ackRes1.statusCode).toBe(200);
    const ackBody1 = JSON.parse(ackRes1.body) as {
      ack: { ackedLevel: string; ackVersion: number; ackedEpisodeId: string };
      updated: boolean;
    };
    expect(ackBody1.ack.ackedLevel).toBe('CRITICAL');
    expect(ackBody1.ack.ackVersion).toBe(1);
    expect(ackBody1.updated).toBe(true);

    // Idempotent downgrade/equal ACK does not regress ackedLevel
    const ackRes2 = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/acknowledge`,
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ level: 'WATCH', episodeId: 'ep_1' }),
    });
    expect(ackRes2.statusCode).toBe(200);
    expect(JSON.parse(ackRes2.body).updated).toBe(false);
    expect((await repos.journeys.getById(journeyId))?.status).toBe('ACTIVE');

    // Paginated GET /notifications redacts internal tokens and exposes dashboardNotifications
    const p1 = await handler({
      httpMethod: 'GET',
      path: `/journeys/${journeyId}/notifications`,
      headers: { authorization: `Bearer ${token}` },
      queryStringParameters: { limit: '1' },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.body).not.toContain('secret-claim-token');
    expect(p1.body).not.toContain('tokenHash');
    const p1Body = JSON.parse(p1.body) as {
      notifications: Array<{ notificationKey: string }>;
      nextCursor?: string;
    };
    expect(p1Body.notifications).toHaveLength(1);
    expect(p1Body.nextCursor).toBeDefined();

    // Stop journey idempotently transitions to STOPPED_BY_USER
    const stop1 = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/stop`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(stop1.statusCode).toBe(200);
    expect(JSON.parse(stop1.body).status).toBe('STOPPED_BY_USER');

    const stop2 = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/stop`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(stop2.statusCode).toBe(200);
    expect(JSON.parse(stop2.body).status).toBe('STOPPED_BY_USER');

    // Re-issuing a Telegram link requires auth and rejects non-ACTIVE stopped journey
    const unauthTgLink = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/telegram/link`,
      queryStringParameters: { token },
    });
    expect(unauthTgLink.statusCode).toBe(401);

    const stoppedTgLink = await handler({
      httpMethod: 'POST',
      path: `/journeys/${journeyId}/telegram/link`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(stoppedTgLink.statusCode).toBe(400);
  });

  it('mints fresh 15m Telegram deep link for ACTIVE journey without exposing secret token or chatId', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-17T17:15:00+05:30';
    const handler = createApiHandler({ repos, nowIso: () => nowIso });

    const createdRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    const created = JSON.parse(createdRes.body) as {
      journeyId: string;
      token: string;
      telegramDeepLink: string;
      journey: { telegramLinked: boolean };
    };
    expect(created.journey.telegramLinked).toBe(false);
    expect(created.telegramDeepLink).toMatch(/^https:\/\/t\.me\/FogModeAlertsBot\?start=[A-Za-z0-9_-]{20,}$/);
    expect(created.telegramDeepLink).not.toContain(created.token);

    const linkRes = await handler({
      httpMethod: 'POST',
      path: `/journeys/${created.journeyId}/telegram/link`,
      headers: { 'X-Journey-Token': created.token },
    });
    expect(linkRes.statusCode).toBe(200);
    const linkBody = JSON.parse(linkRes.body) as {
      telegramDeepLink: string;
      expiresInSeconds: number;
    };
    expect(linkBody.expiresInSeconds).toBe(900);
    expect(linkBody.telegramDeepLink).not.toBe(created.telegramDeepLink);
  });

  it('serves allowlisted summary and chronological history without leaking secrets, supports mock Telegram mode, and handles CORS preflight', async () => {
    const repos = createInMemoryRepos();
    const simNow = '2026-12-18T12:15:00+05:30';
    const ttl = Math.floor(Date.now() / 1000) + 3600;

    await repos.snapshots.put(
      {
        trainNumber: '12367',
        startDate: '2026-12-18',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-18T13:00:00+05:30',
            arrival: { at: '2026-12-18T13:20:00+05:30', provenance: 'predicted' },
          },
        ],
        sourceUpdatedAt: '2026-12-18T12:14:00+05:30',
        fetchedAt: simNow,
        label: 'SIMULATED',
        source: 'simulated',
      },
      ttl
    );
    await repos.snapshots.put(
      {
        trainNumber: '20801',
        startDate: '2026-12-18',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-18T14:00:00+05:30',
            departure: { at: '2026-12-18T14:15:00+05:30', provenance: 'predicted' },
          },
        ],
        sourceUpdatedAt: '2026-12-18T12:14:00+05:30',
        fetchedAt: simNow,
        label: 'SIMULATED',
        source: 'simulated',
      },
      ttl
    );

    const handler = createApiHandler({
      repos,
      nowIso: () => simNow,
      defaultDataMode: 'SIMULATED',
      mockTelegramLink: true,
    });

    // 1. CORS OPTIONS preflight from Vite dev server
    const corsRes = await handler({
      httpMethod: 'OPTIONS',
      path: '/journeys',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'Authorization, X-Journey-Token, Content-Type',
      },
    });
    expect(corsRes.statusCode).toBe(204);
    expect(corsRes.headers['access-control-allow-origin']).toBe('*');
    expect(corsRes.headers['access-control-allow-methods']).toContain('OPTIONS');
    expect(corsRes.headers['access-control-allow-headers']).toContain('authorization');
    expect(corsRes.headers['access-control-allow-headers']).toContain('x-journey-token');

    // 2. Mock Telegram mode on POST /journeys and POST /journeys/:id/telegram/link
    const createRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
      }),
    });
    expect(createRes.statusCode).toBe(201);
    const created = JSON.parse(createRes.body) as {
      journeyId: string;
      token: string;
      telegramDeepLink: string;
      mock?: boolean;
      journey: { dataMode: string };
    };
    expect(created.mock).toBe(true);
    expect(created.journey.dataMode).toBe('SIMULATED');
    expect(created.telegramDeepLink).toContain('mock_dev_link_not_active');

    const linkRes = await handler({
      httpMethod: 'POST',
      path: `/journeys/${created.journeyId}/telegram/link`,
      headers: { 'x-journey-token': created.token },
    });
    expect(linkRes.statusCode).toBe(200);
    const linkBody = JSON.parse(linkRes.body) as {
      journeyId: string;
      telegramDeepLink: string;
      expiresAt: string;
      expiresInSeconds: number;
      mock?: boolean;
    };
    expect(linkBody.mock).toBe(true);
    expect(linkBody.expiresInSeconds).toBe(900);
    expect(linkBody.telegramDeepLink).toContain('mock_dev_link_not_active');

    // Attach sensitive internal fields in repos to verify public endpoints exclude ALL of them
    await repos.journeys.bindTelegram(created.journeyId, '99887766', simNow);
    await repos.risks.append(
      {
        journeyId: created.journeyId,
        evaluatedAt: '2026-12-18T12:12:00+05:30',
        tickId: 'secret-tick-2',
        evaluation: {
          level: 'WATCH',
          marginMinutes: 15,
          totalBufferMinutes: 7,
          pessimisticMarginMinutes: 8,
          reasons: ['WATCH_BUFFER_TIGHT'],
          dataLabel: 'SIMULATED',
          evaluatedAt: '2026-12-18T12:12:00+05:30',
          stale: false,
        },
        decisionReason: 'WATCH_TWO_FRESH_CONFIRMATIONS',
        alertDecision: 'INTENT_TRIGGERED',
        notificationIntentStatus: 'PERSISTED_CLAIMED',
        notified: false,
      },
      ttl
    );
    await repos.risks.append(
      {
        journeyId: created.journeyId,
        evaluatedAt: '2026-12-18T12:10:00+05:30',
        tickId: 'secret-tick-1',
        evaluation: {
          level: 'SAFE',
          marginMinutes: 40,
          totalBufferMinutes: 7,
          pessimisticMarginMinutes: 33,
          reasons: [],
          dataLabel: 'SIMULATED',
          evaluatedAt: '2026-12-18T12:10:00+05:30',
          stale: false,
        },
        decisionReason: 'INITIAL_BASELINE_SAFE',
        alertDecision: 'NONE',
        notificationIntentStatus: 'NONE',
        notified: false,
      },
      ttl
    );
    await repos.notifications.claim({
      journeyId: created.journeyId,
      level: 'WATCH',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:WATCH:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'CLAIMED',
      channel: 'DASHBOARD',
      messageText: 'SECRET_PROTECTED_MESSAGE_TEXT',
      claimToken: 'SECRET_CLAIM_TOKEN',
      telegramMessageId: 771122,
      lastError: 'SECRET_INTERNAL_ERROR',
      createdAt: '2026-12-18T12:12:00+05:30',
      retryCount: 1,
    });
    await repos.ack.putAck({
      journeyId: created.journeyId,
      ackedLevel: 'WATCH',
      ackedEpisodeId: 'ep_1',
      ackedNotificationKey: 'ESCALATION:ep_1:WATCH:1',
      ackedAtIso: simNow,
    });

    // 3. GET /journeys/:id public summary + privacy checks
    const summaryRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}`,
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.body).not.toContain('99887766');
    expect(summaryRes.body).not.toContain('tokenHash');
    expect(summaryRes.body).not.toContain(created.token);
    expect(summaryRes.body).not.toContain('SECRET_');
    const summaryBody = JSON.parse(summaryRes.body) as {
      journey: { journeyId: string; telegramLinked: boolean; dataMode: string };
      lifecycle: { status: string };
      currentRisk: { evaluation: { level: string } };
      trainASummary: { label: string; ageMinutes: number; interchangeCall: { stationCode: string } };
      trainBSummary: { label: string; ageMinutes: number; interchangeCall: { stationCode: string } };
    };
    expect(summaryBody.journey.journeyId).toBe(created.journeyId);
    expect(summaryBody.journey.telegramLinked).toBe(true);
    expect(summaryBody.lifecycle.status).toBe('ACTIVE');
    expect(summaryBody.currentRisk.evaluation.level).toBe('WATCH');
    expect(summaryBody.trainASummary.label).toBe('SIMULATED');
    expect(summaryBody.trainASummary.ageMinutes).toBe(1);
    expect(summaryBody.trainASummary.interchangeCall.stationCode).toBe('PNBE');

    // 4. GET /journeys/:id/history chronological sorting + strict privacy
    const histRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/history`,
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body).not.toContain('SECRET_PROTECTED_MESSAGE_TEXT');
    expect(histRes.body).not.toContain('SECRET_CLAIM_TOKEN');
    expect(histRes.body).not.toContain('SECRET_INTERNAL_ERROR');
    expect(histRes.body).not.toContain('771122');
    expect(histRes.body).not.toContain('99887766');
    expect(histRes.body).not.toContain('ackedAt');
    expect(histRes.body).not.toContain('secret-tick');
    const histBody = JSON.parse(histRes.body) as {
      journeyId: string;
      history: Array<{ evaluatedAt: string; level: string; decisionReason: string }>;
      notifications: Array<{ level: string; status: string; channel: string }>;
    };
    expect(histBody.history.map((h) => h.level)).toEqual(['SAFE', 'WATCH']);
    expect(histBody.history[0]!.decisionReason).toBe('INITIAL_BASELINE_SAFE');
    expect(histBody.notifications).toHaveLength(1);
    expect(histBody.notifications[0]!.status).toBe('CLAIMED');

    // 5. Missing journey 404 on both endpoints
    expect((await handler({ httpMethod: 'GET', path: '/journeys/jrn_none' })).statusCode).toBe(404);
    expect((await handler({ httpMethod: 'GET', path: '/journeys/jrn_none/history' })).statusCode).toBe(404);
  });

  // --- Destination Validation Additions (4 tests) ---
  it('destination validation: trims and uppercases lowercase destinationStation', async () => {
    const repos = createInMemoryRepos();
    const handler = createApiHandler({ repos, nowIso: () => '2026-12-18T12:00:00+05:30' });
    const res = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: '  ndls ',
        dataMode: 'SIMULATED',
      }),
    });
    expect(res.statusCode).toBe(201);
    expect(
      (JSON.parse(res.body) as { journey: { destinationStation?: string } }).journey
        .destinationStation
    ).toBe('NDLS');
  });

  it('destination validation: rejects inner spaces, tabs, and %09 with 400 VALIDATION_ERROR', async () => {
    const repos = createInMemoryRepos();
    const handler = createApiHandler({ repos, nowIso: () => '2026-12-18T12:00:00+05:30' });
    for (const badDest of ['ND LS', 'ND\tLS', 'ND%09LS']) {
      const badRes = await handler({
        httpMethod: 'POST',
        path: '/journeys',
        body: JSON.stringify({
          trainANumber: '99201',
          trainADate: '2026-12-18',
          trainBNumber: '99202',
          trainBDate: '2026-12-18',
          interchangeStation: 'PNBE',
          destinationStation: badDest,
          dataMode: 'SIMULATED',
        }),
      });
      expect(badRes.statusCode).toBe(400);
      expect((JSON.parse(badRes.body) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR'
      );
    }
  });

  it('destination validation: rejects destinationStation equal to interchangeStation with 400', async () => {
    const repos = createInMemoryRepos();
    const handler = createApiHandler({ repos, nowIso: () => '2026-12-18T12:00:00+05:30' });
    const eqRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'pnbe',
        destinationStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    expect(eqRes.statusCode).toBe(400);
  });

  it('destination validation: keeps omitted destinationStation backward-compatible with 201', async () => {
    const repos = createInMemoryRepos();
    const handler = createApiHandler({ repos, nowIso: () => '2026-12-18T12:00:00+05:30' });
    const omitRes = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    expect(omitRes.statusCode).toBe(201);
    expect(
      (JSON.parse(omitRes.body) as { journey: { destinationStation?: string } }).journey
        .destinationStation
    ).toBeUndefined();
  });

  // --- GET /journeys/:id/alternatives Route Additions (9 tests) ---
  async function setupAlternativesHandler() {
    const repos = createInMemoryRepos();
    const simNow = '2026-12-18T15:15:00+05:30';
    const handler = createApiHandler({ repos, nowIso: () => simNow });
    const cWith = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        dataMode: 'SIMULATED',
      }),
    });
    const jWith = JSON.parse(cWith.body) as { journeyId: string; token: string };
    const cNoDest = await handler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      }),
    });
    const jNoDest = JSON.parse(cNoDest.body) as { journeyId: string; token: string };

    const epoch = Math.floor(Date.parse(simNow) / 1000);
    await repos.snapshots.put(
      {
        trainNumber: '99201',
        startDate: '2026-12-18',
        sourceUpdatedAt: simNow,
        fetchedAt: simNow,
        label: 'SIMULATED',
        source: 'simulated',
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
        sourceUpdatedAt: simNow,
        fetchedAt: simNow,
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
    return { handler, jWith, jNoDest };
  }

  it('alternatives: returns 401 when token is missing', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    expect(
      (await handler({ httpMethod: 'GET', path: `/journeys/${jWith.journeyId}/alternatives` }))
        .statusCode
    ).toBe(401);
  });

  it('alternatives: returns 401 when token header is wrong', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    expect(
      (
        await handler({
          httpMethod: 'GET',
          path: `/journeys/${jWith.journeyId}/alternatives`,
          headers: { 'x-journey-token': 'wrong-token' },
        })
      ).statusCode
    ).toBe(401);
  });

  it('alternatives: rejects ?token= query string with 401', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    expect(
      (
        await handler({
          httpMethod: 'GET',
          path: `/journeys/${jWith.journeyId}/alternatives`,
          queryStringParameters: { token: jWith.token },
        })
      ).statusCode
    ).toBe(401);
  });

  it('alternatives: returns 404 for unknown journey id', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    expect(
      (
        await handler({
          httpMethod: 'GET',
          path: '/journeys/jrn_does_not_exist/alternatives',
          headers: { authorization: `Bearer ${jWith.token}` },
        })
      ).statusCode
    ).toBe(404);
  });

  it('alternatives: responds 204 to OPTIONS preflight with CORS headers', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    const preflight = await handler({
      httpMethod: 'OPTIONS',
      path: `/journeys/${jWith.journeyId}/alternatives`,
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
  });

  it('alternatives: returns 200 OK with SIMULATED alternatives, cachedAt alias, and exact seatDisclaimer', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    const okRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${jWith.journeyId}/alternatives`,
      headers: { 'x-journey-token': jWith.token },
    });
    expect(okRes.statusCode).toBe(200);
    const okBody = JSON.parse(okRes.body) as {
      availability: string;
      dataLabel: string;
      cachedAt: string | null;
      fetchedAt: string | null;
      seatDisclaimer: string;
      alternatives: Array<{ trainNumber: string }>;
    };
    expect(okBody.availability).toBe('OK');
    expect(okBody.dataLabel).toBe('SIMULATED');
    expect(okBody.cachedAt).toBe(okBody.fetchedAt);
    expect(okBody.seatDisclaimer).toBe(
      'Seat availability not verified. Book on the official railway platform.'
    );
    expect(okBody.alternatives.length).toBeGreaterThan(0);
    expect(okRes.headers['cache-control']).toBe('private, no-store');
    // Confirm shared /health headers remain unmutated
    const healthRes = await handler({ httpMethod: 'GET', path: '/health' });
    expect(healthRes.headers['cache-control']).toBeUndefined();
  });

  it('alternatives: returns 200 NO_DESTINATION when destinationStation omitted', async () => {
    const { handler, jNoDest } = await setupAlternativesHandler();
    const noDestRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${jNoDest.journeyId}/alternatives`,
      headers: { authorization: `Bearer ${jNoDest.token}` },
    });
    expect(noDestRes.statusCode).toBe(200);
    expect((JSON.parse(noDestRes.body) as { availability: string }).availability).toBe(
      'NO_DESTINATION'
    );
  });

  it('alternatives: returns 200 NOT_ELIGIBLE after journey is stopped', async () => {
    const { handler, jWith } = await setupAlternativesHandler();
    await handler({
      httpMethod: 'POST',
      path: `/journeys/${jWith.journeyId}/stop`,
      headers: { authorization: `Bearer ${jWith.token}` },
    });
    const stoppedRes = await handler({
      httpMethod: 'GET',
      path: `/journeys/${jWith.journeyId}/alternatives`,
      headers: { 'x-journey-token': jWith.token },
    });
    expect(stoppedRes.statusCode).toBe(200);
    expect((JSON.parse(stoppedRes.body) as { availability: string }).availability).toBe(
      'NOT_ELIGIBLE'
    );
    expect((JSON.parse(stoppedRes.body) as { reasonCode: string }).reasonCode).toBe(
      'STOPPED_BY_USER'
    );
  });

  it('alternatives: refuses LIVE fallback when disabled, serves cached LIVE results via HTTP without double-charging budget, and isolates provider failures from /risk', async () => {
    const { createDefaultAlternativesProviders } = await import(
      '../services/alternativesProviders'
    );
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T17:00:00+05:30';
    const ttl = Math.floor(Date.parse(nowIso) / 1000) + 3600;

    await repos.snapshots.put(
      {
        trainNumber: '12367',
        startDate: '2026-12-18',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-18T16:50:00+05:30',
            arrival: { at: '2026-12-18T17:10:00+05:30', provenance: 'predicted' },
          },
        ],
        sourceUpdatedAt: '2026-12-18T16:55:00+05:30',
        fetchedAt: nowIso,
        label: 'LIVE',
        source: 'railradar',
      },
      ttl
    );
    await repos.snapshots.put(
      {
        trainNumber: '20801',
        startDate: '2026-12-18',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-18T17:20:00+05:30',
            departure: { at: '2026-12-18T17:25:00+05:30', provenance: 'predicted' },
          },
        ],
        sourceUpdatedAt: '2026-12-18T16:55:00+05:30',
        fetchedAt: nowIso,
        label: 'LIVE',
        source: 'railradar',
      },
      ttl
    );

    // Sync budget & seed fresh LIVE risk snapshots so /risk works cleanly
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 18,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });

    const disabledHandler = createApiHandler({
      repos,
      nowIso: () => nowIso,
      alternativesProviders: createDefaultAlternativesProviders({
        profile: 'demo',
        enableLiveRailRadar: false,
        budgetRepo: repos.budget,
      }),
    });

    const createdRes = await disabledHandler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        dataMode: 'LIVE',
      }),
    });
    expect(createdRes.statusCode).toBe(201);
    const created = JSON.parse(createdRes.body) as { journeyId: string; token: string };

    // 1. Disabled LIVE does NOT fall back to SIMULATED
    const disAlt = await disabledHandler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/alternatives`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(disAlt.statusCode).toBe(200);
    const disBody = JSON.parse(disAlt.body) as { availability: string; reasonCode: string };
    expect(disBody.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(disBody.reasonCode).toBe('LIVE_ALTERNATIVES_NOT_ENABLED');

    // 2. Enabled LIVE with mocked fetch succeeds, caches, and second call consumes 0 budget
    let fetchCalls = 0;
    const enabledHandler = createApiHandler({
      repos,
      nowIso: () => nowIso,
      alternativesProviders: createDefaultAlternativesProviders({
        profile: 'prod',
        enableLiveRailRadar: true,
        apiKey: 'fake_live_key_for_test_only',
        budgetRepo: repos.budget,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                from: { code: 'PNBE' },
                to: { code: 'NDLS' },
                trains: [
                  {
                    train: { number: '12309', name: 'Rajdhani Exp' },
                    from: { code: 'PNBE', departure: '19:10', day: 1, sequence: 1 },
                    to: { code: 'NDLS', arrival: '07:40', day: 2, sequence: 6 },
                    live: {
                      type: 'upcoming',
                      startDate: '2026-12-18',
                      expectedDepartureTime: '2026-12-18T19:20:00+05:30',
                    },
                  },
                ],
              },
            }),
            { status: 200 }
          );
        },
      }),
    });

    const firstLive = await enabledHandler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/alternatives`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(firstLive.statusCode).toBe(200);
    const firstBody = JSON.parse(firstLive.body) as {
      availability: string;
      dataLabel: string;
      alternatives: Array<{ trainNumber: string }>;
    };
    expect(firstBody.availability).toBe('OK');
    expect(firstBody.dataLabel).toBe('LIVE');
    expect(firstBody.alternatives[0]!.trainNumber).toBe('12309');
    expect(fetchCalls).toBe(1);
    expect((await repos.budget.get('2026-12-14')).used).toBe(19);

    const secondLive = await enabledHandler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/alternatives`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(secondLive.statusCode).toBe(200);
    expect(fetchCalls).toBe(1);
    expect((await repos.budget.get('2026-12-14')).used).toBe(19);

    // 3. Risk endpoint remains intact regardless
    const riskRes = await disabledHandler({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/risk`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(riskRes.statusCode).toBe(200);
  });

  it('validates trainANumber and trainBNumber strictly as 3..10 ASCII digits while preserving trim and leading zeros', async () => {
    const handler = createApiHandler({ repos: createInMemoryRepos() });
    const invalidTrainNumbers = [
      '../x12',
      '..\\x12',
      '12/34',
      'C:123',
      '12 34',
      'abc12',
      '１２３６７',
      '',
    ];

    for (const bad of invalidTrainNumbers) {
      const badARes = await handler({
        httpMethod: 'POST',
        path: '/journeys',
        body: JSON.stringify({
          trainANumber: bad,
          trainADate: '2026-12-10',
          trainBNumber: '20801',
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
        }),
      });
      expect(badARes.statusCode, `trainANumber=${bad}`).toBe(400);
      expect((JSON.parse(badARes.body) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR'
      );

      const badBRes = await handler({
        httpMethod: 'POST',
        path: '/journeys',
        body: JSON.stringify({
          trainANumber: '12367',
          trainADate: '2026-12-10',
          trainBNumber: bad,
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
        }),
      });
      expect(badBRes.statusCode, `trainBNumber=${bad}`).toBe(400);
      expect((JSON.parse(badBRes.body) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR'
      );
    }

    for (const validCase of [
      { rawA: '12367', expectedA: '12367', rawB: '20801', expectedB: '20801' },
      { rawA: ' 12367\t', expectedA: '12367', rawB: ' 01234\t', expectedB: '01234' },
    ]) {
      const okRes = await handler({
        httpMethod: 'POST',
        path: '/journeys',
        body: JSON.stringify({
          trainANumber: validCase.rawA,
          trainADate: '2026-12-10',
          trainBNumber: validCase.rawB,
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
        }),
      });
      expect(okRes.statusCode).toBe(201);
      const parsed = JSON.parse(okRes.body) as {
        journey: { trainANumber: string; trainBNumber: string };
      };
      expect(parsed.journey.trainANumber).toBe(validCase.expectedA);
      expect(parsed.journey.trainBNumber).toBe(validCase.expectedB);
    }
  });

  it('blocks legacy path-traversal train numbers in local recorded risk fallback while loading contained valid samples', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fog-mode-risk-loader-'));
    try {
      const privateDir = path.join(tmpRoot, 'private');
      mkdirSync(privateDir, { recursive: true });

      const samplePayload = (trainNumber: string, arrTime: string, depTime?: string) => ({
        success: true,
        data: {
          trainNumber,
          startDate: '2026-12-10',
          lastUpdatedAt: '2026-12-10T18:10:00+05:30',
          route: [
            {
              stationCode: 'PNBE',
              isHalt: true,
              scheduledArrival: '2026-12-10T16:48:00+05:30',
              actualArrival: arrTime,
              ...(depTime
                ? {
                    scheduledDeparture: '2026-12-10T17:30:00+05:30',
                    actualDeparture: depTime,
                  }
                : {}),
              provenance: 'observed',
            },
          ],
        },
      });

      // Valid JSON placed OUTSIDE <tmp>/private to test traversal blocking
      writeFileSync(
        path.join(tmpRoot, 'x_2026-12-10.json'),
        JSON.stringify(samplePayload('../x', '2026-12-10T17:00:00+05:30')),
        'utf8'
      );
      writeFileSync(
        path.join(privateDir, '12367_2026-12-10.json'),
        JSON.stringify(samplePayload('12367', '2026-12-10T17:27:48+05:30')),
        'utf8'
      );
      writeFileSync(
        path.join(privateDir, '20801_2026-12-10.json'),
        JSON.stringify(
          samplePayload('20801', '2026-12-10T17:49:35+05:30', '2026-12-10T18:08:43+05:30')
        ),
        'utf8'
      );

      const repos = createInMemoryRepos();
      const legacyJourney: Journey = {
        journeyId: 'jrn_legacy_trav',
        tokenHash: 'hash_legacy',
        trainANumber: '../x',
        trainADate: '2026-12-10',
        trainBNumber: '20801',
        trainBDate: '2026-12-10',
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 25,
        profilePreset: 'luggage',
        language: 'en',
        dataMode: 'RECORDED',
        status: 'ACTIVE',
        nextCheckAt: '2026-12-10T17:00:00+05:30',
        alertState: {
          confirmedLevel: 'UNKNOWN',
          pendingCount: 0,
          lastFreshKey: '',
          reminders: 0,
        },
        createdAt: '2026-12-10T16:00:00+05:30',
        updatedAt: '2026-12-10T16:00:00+05:30',
      };
      await repos.journeys.create(legacyJourney);

      const handler = createApiHandler({
        repos,
        nowIso: () => '2026-12-10T18:10:00+05:30',
        allowLocalRecordedFallback: true,
        privateSamplesDir: privateDir,
      });

      const legacyRisk = await handler({
        httpMethod: 'GET',
        path: `/journeys/${legacyJourney.journeyId}/risk`,
      });
      expect(legacyRisk.statusCode).toBe(200);
      const legacyBody = JSON.parse(legacyRisk.body) as {
        evaluation: { level: string; reasons: string[] };
      };
      expect(legacyBody.evaluation.level).toBe('UNKNOWN');
      expect(legacyBody.evaluation.reasons).toContain('MISSING_ARRIVAL_A');

      // Valid contained RECORDED journey loads cleanly
      const validCreate = await handler({
        httpMethod: 'POST',
        path: '/journeys',
        body: JSON.stringify({
          trainANumber: '12367',
          trainADate: '2026-12-10',
          trainBNumber: '20801',
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
          dataMode: 'RECORDED',
        }),
      });
      expect(validCreate.statusCode).toBe(201);
      const { journeyId: validId } = JSON.parse(validCreate.body) as { journeyId: string };
      const validRisk = await handler({
        httpMethod: 'GET',
        path: `/journeys/${validId}/risk`,
      });
      expect(validRisk.statusCode).toBe(200);
      const validBody = JSON.parse(validRisk.body) as {
        evaluation: { level: string; dataLabel: string };
      };
      expect(validBody.evaluation.level).toBe('WATCH');
      expect(validBody.evaluation.dataLabel).toBe('RECORDED');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B7.6 Issue A: excludes rejected evaluations from /history while keeping RISK# audit trail, avoids reconcile sync lock, supports recovery, and preserves legacy rows & pagination', async () => {
    const repos = createInMemoryRepos();
    const createHandler = createApiHandler({
      repos,
      nowIso: () => '2026-12-17T18:05:00+05:30',
      allowSimulatedFallback: false,
    });
    const createdRes = await createHandler({
      httpMethod: 'POST',
      path: '/journeys',
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        requiredTransferMinutes: 25,
        dataMode: 'LIVE',
      }),
    });
    const created = JSON.parse(createdRes.body) as { journeyId: string; token: string };

    let tickClock = '2026-12-17T18:08:00+05:30';
    let currentSnaps: Record<string, TrainSnapshot> = {
      '12367': {
        trainNumber: '12367',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: '2026-12-17T18:07:30+05:30',
        fetchedAt: '2026-12-17T18:07:30+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T17:00:00+05:30',
            arrival: { at: '2026-12-17T18:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        trainNumber: '20801',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: '2026-12-17T18:07:30+05:30',
        fetchedAt: '2026-12-17T18:07:30+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T17:50:00+05:30',
            departure: { at: '2026-12-17T18:07:00+05:30', provenance: 'observed' },
          },
        ],
      },
    };
    const coord = {
      providerLabel: 'LIVE' as const,
      async getOrFetch(opts: { trainNumber: string }) {
        const snapshot = currentSnaps[opts.trainNumber]!;
        await repos.snapshots.put(snapshot, Math.floor(Date.parse(tickClock) / 1000) + 300);
        return { snapshot, origin: 'live' as const };
      },
    } as unknown as SnapshotCoordinator;

    // 1. Fresh MISSED_ESTIMATED accepted
    await runMonitorTick(
      { scheduledAt: tickClock },
      { repos, coordinator: coord, nowIso: () => tickClock }
    );
    const jAfterMissed = (await repos.journeys.getById(created.journeyId))!;
    expect(jAfterMissed.lastRisk?.level).toBe('MISSED');

    // 2. Cached/older SAFE rejected
    tickClock = jAfterMissed.nextCheckAt;
    currentSnaps = {
      '12367': {
        ...currentSnaps['12367']!,
        sourceUpdatedAt: '2026-12-17T18:06:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T17:00:00+05:30',
            arrival: { at: '2026-12-17T18:15:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        ...currentSnaps['20801']!,
        sourceUpdatedAt: '2026-12-17T18:06:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T17:50:00+05:30',
            departure: { at: '2026-12-17T19:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
    };
    await runMonitorTick(
      { scheduledAt: tickClock },
      { repos, coordinator: coord, nowIso: () => tickClock }
    );

    const readNow = '2026-12-17T18:14:00+05:30';
    const readHandler = createApiHandler({
      repos,
      nowIso: () => readNow,
      allowSimulatedFallback: false,
    });
    const summaryRes = await readHandler({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` });
    const historyRes = await readHandler({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/history` });
    const riskRes = await readHandler({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/risk` });

    const summaryBody = JSON.parse(summaryRes.body);
    const historyBody = JSON.parse(historyRes.body) as {
      history: Array<{ level: string; evaluatedAt: string; decisionReason: string }>;
    };
    const riskBody = JSON.parse(riskRes.body);

    expect(historyBody.history).toHaveLength(1);
    expect(historyBody.history[0]!.level).toBe('MISSED');
    expect(historyBody.history[0]!.decisionReason).toBe('MISSED_ESTIMATED_IMMEDIATE');
    expect(historyRes.body).not.toContain('assessmentDisposition');
    expect(summaryRes.body).not.toContain('assessmentDisposition');
    expect(riskRes.body).not.toContain('assessmentDisposition');

    // Internal audit trail still retains rejected row
    expect(
      await repos.risks.listByJourney(created.journeyId, 50, Math.floor(Date.parse(readNow) / 1000))
    ).toHaveLength(2);

    // Verify summary, /risk, and /history satisfy reconcile() invariants without sync lock
    expect(Date.parse(riskBody.evaluation.evaluatedAt)).toBe(
      Date.parse(summaryBody.currentRisk.evaluation.evaluatedAt)
    );
    expect(riskBody.evaluation.level).toBe('MISSED');
    expect(summaryBody.currentRisk.evaluation.level).toBe('MISSED');
    expect(Date.parse(historyBody.history.at(-1)!.evaluatedAt)).toBe(
      Date.parse(riskBody.evaluation.evaluatedAt)
    );
    expect(historyBody.history.at(-1)!.level).toBe(riskBody.evaluation.level);

    // alternativesService uses authoritative risk (does not trust rejected cached SAFE snapshot)
    const jNow = (await repos.journeys.getById(created.journeyId))!;
    const altRes = await getJourneyAlternatives(jNow, repos, {
      nowIso: readNow,
      alternativesProviders: {
        LIVE: {
          label: 'LIVE',
          async fetchCandidates() {
            return {
              fetchedAt: readNow,
              upstreamRequests: 0,
              candidates: [
                {
                  trainNumber: '12309',
                  departureAt: '2026-12-17T19:30:00+05:30',
                  departureProvenance: 'predicted',
                  fromStation: 'PNBE',
                  toStation: 'NDLS',
                  boardingDate: '2026-12-17',
                  dataLabel: 'LIVE',
                },
              ],
            };
          },
        },
      },
    });
    expect(altRes.basis?.anchorAt).toBe('2026-12-17T18:20:00+05:30');

    // 3. Many REJECTED records + legacy undefined-disposition entry still paginate cleanly
    const histTtl = Math.floor(Date.parse('2026-12-17T18:30:00+05:30') / 1000) + 3600;
    for (let i = 0; i < 6; i++) {
      await repos.risks.append(
        {
          journeyId: created.journeyId,
          evaluatedAt: `2026-12-17T18:${15 + i}:00+05:30`,
          evaluation: { ...summaryBody.currentRisk.evaluation, evaluatedAt: `2026-12-17T18:${15 + i}:00+05:30` },
          decisionReason: 'CACHED_READ_NO_CLEARANCE',
          assessmentDisposition: 'REJECTED',
          notified: false,
        },
        histTtl
      );
    }
    await repos.risks.append(
      {
        journeyId: created.journeyId,
        evaluatedAt: '2026-12-17T18:22:00+05:30',
        evaluation: {
          ...summaryBody.currentRisk.evaluation,
          level: 'CRITICAL',
          evaluatedAt: '2026-12-17T18:22:00+05:30',
        },
        decisionReason: 'LEGACY_PRE_B76_ENTRY',
        notified: false,
      },
      histTtl
    );

    const pagedHist = JSON.parse(
      (
        await readHandler({
          httpMethod: 'GET',
          path: `/journeys/${created.journeyId}/history`,
          queryStringParameters: { limit: '2' },
        })
      ).body
    ) as { history: Array<{ level: string; decisionReason: string }> };
    expect(pagedHist.history.map((h) => h.decisionReason)).toEqual([
      'MISSED_ESTIMATED_IMMEDIATE',
      'LEGACY_PRE_B76_ENTRY',
    ]);
  });

  it('B7.6 Issue B: advances read-time evidence age cleanly, prevents snapshot mixing/TTL drift, fails closed beyond 15m and on bad timestamps, and keeps RECORDED/SIMULATED accurate', async () => {
    const repos = createInMemoryRepos();
    const createHandler = createApiHandler({
      repos,
      nowIso: () => '2026-12-17T11:55:00+05:30',
      allowSimulatedFallback: false,
    });
    const created = JSON.parse(
      (
        await createHandler({
          httpMethod: 'POST',
          path: '/journeys',
          body: JSON.stringify({
            trainANumber: '12367',
            trainADate: '2026-12-17',
            trainBNumber: '20801',
            trainBDate: '2026-12-17',
            interchangeStation: 'PNBE',
            requiredTransferMinutes: 25,
            dataMode: 'LIVE',
          }),
        })
      ).body
    ) as { journeyId: string };

    const t0 = '2026-12-17T12:00:00+05:30';
    let currentClock = t0;
    let snaps: Record<string, TrainSnapshot> = {
      '12367': {
        trainNumber: '12367',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: t0,
        fetchedAt: t0,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T12:20:00+05:30',
            arrival: { at: '2026-12-17T12:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        trainNumber: '20801',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: t0,
        fetchedAt: t0,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T13:50:00+05:30',
            departure: { at: '2026-12-17T13:50:00+05:30', provenance: 'predicted' },
          },
        ],
      },
    };
    const coord = {
      providerLabel: 'LIVE' as const,
      async getOrFetch(opts: { trainNumber: string }) {
        const s = snaps[opts.trainNumber]!;
        await repos.snapshots.put(s, Math.floor(Date.parse(currentClock) / 1000) + 300);
        return { snapshot: s, origin: 'live' as const };
      },
    } as unknown as SnapshotCoordinator;

    // T0 accepted SAFE
    await runMonitorTick({ scheduledAt: t0 }, { repos, coordinator: coord, nowIso: () => t0 });

    // Rejected check at T0+10m with different/cached observed departed snapshot -> must NOT overwrite lastRisk or leak into summary
    const t1 = '2026-12-17T12:10:00+05:30';
    currentClock = t1;
    snaps = {
      '12367': snaps['12367']!,
      '20801': {
        trainNumber: '20801',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: '2026-12-17T12:00:00+05:30',
        fetchedAt: t1,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T13:50:00+05:30',
            departure: { at: '2026-12-17T12:04:00+05:30', provenance: 'observed' },
          },
        ],
      },
    };
    await runMonitorTick({ scheduledAt: t1 }, { repos, coordinator: coord, nowIso: () => t1 });
    // Overwrite cache entry directly with mismatched sourceUpdatedAt to ensure summary ignores mismatched cache too
    await repos.snapshots.put(
      {
        ...snaps['20801']!,
        sourceUpdatedAt: '2026-12-17T12:02:00+05:30',
      },
      Math.floor(Date.parse(t1) / 1000) + 120
    );

    let apiClock = '2026-12-17T12:10:00+05:30';
    const api = createApiHandler({
      repos,
      nowIso: () => apiClock,
      allowSimulatedFallback: false,
    });

    // At T0 + 10m: ageMinutes = 10, SAFE, evaluatedAt stays T0, lastCheckedAt = T0+10m, B departure remains 13:50
    const s10 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` })).body);
    const r10 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/risk` })).body);
    const h10 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/history` })).body);
    expect(s10.journey.lastCheckedAt).toBe(t1);
    expect(s10.currentRisk.evaluation.level).toBe('SAFE');
    expect(s10.currentRisk.evaluation.evaluatedAt).toBe(t0);
    expect(s10.currentRisk.evaluation.ageMinutesA).toBe(10);
    expect(s10.currentRisk.evaluation.ageMinutesB).toBe(10);
    expect(s10.trainASummary.ageMinutes).toBe(10);
    expect(s10.trainBSummary.ageMinutes).toBe(10);
    expect(s10.trainBSummary.sourceUpdatedAt).toBe(t0);
    expect(s10.trainBSummary.interchangeCall.departure.at).toBe('2026-12-17T13:50:00+05:30');
    expect(r10.evaluation.level).toBe('SAFE');
    expect(r10.evaluation.ageMinutesB).toBe(10);
    expect(Date.parse(s10.currentRisk.evaluation.evaluatedAt)).toBe(Date.parse(r10.evaluation.evaluatedAt));
    expect(s10.currentRisk.evaluation.sourceUpdatedAtB).toBe(r10.evaluation.sourceUpdatedAtB);
    expect(h10.history).toHaveLength(1);

    // At T0 + 15m exact boundary (even after 300s snapshot TTL expiry): still SAFE, stale=false, ageMinutes=15
    apiClock = '2026-12-17T12:15:00+05:30';
    const s15 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` })).body);
    const r15 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/risk` })).body);
    expect(s15.currentRisk.evaluation.level).toBe('SAFE');
    expect(s15.currentRisk.evaluation.stale).toBe(false);
    expect(s15.trainASummary.ageMinutes).toBe(15);
    expect(s15.trainBSummary.interchangeCall.departure.at).toBe('2026-12-17T13:50:00+05:30');
    expect(r15.evaluation.level).toBe('SAFE');
    expect(r15.evaluation.ageMinutesA).toBe(15);

    // At T0 + 15m 1s and T0 + 16m (> 15m threshold): BOTH endpoints deterministically degrade to UNKNOWN STALE_DATA, zero reconcile lock
    apiClock = '2026-12-17T12:15:01+05:30';
    const s15_1 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` })).body);
    apiClock = '2026-12-17T12:16:00+05:30';
    const s16 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` })).body);
    const r16 = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/risk` })).body);
    expect(s15_1.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(s16.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(s16.currentRisk.evaluation.stale).toBe(true);
    expect(s16.currentRisk.evaluation.reasons).toContain('STALE_DATA');
    expect(s16.trainASummary.ageMinutes).toBe(16);
    expect(r16.evaluation.level).toBe('UNKNOWN');
    expect(r16.evaluation.stale).toBe(true);
    expect(r16.evaluation.evaluatedAt).toBe(t0);
    expect(s16.currentRisk.evaluation.evaluatedAt).toBe(t0);
    expect(r16.evaluation.projectedAt).toBe('2026-12-17T12:16:00+05:30');
    expect(s16.currentRisk.evaluation.projectedAt).toBe('2026-12-17T12:16:00+05:30');
    expect(s16.currentRisk.evaluation.assessmentAgeMinutesA).toBe(0);

    // Missing / invalid / future timestamps fail closed to UNKNOWN with null ageMinutes (never 0)
    await repos.journeys.create({
      journeyId: 'j_bad_ts',
      tokenHash: 'h_bad',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'SAFE', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'SAFE',
        reasons: ['SAFE_MARGIN'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        sourceUpdatedAtA: 'not-a-timestamp',
        sourceUpdatedAtB: undefined,
        stale: false,
      },
      createdAt: t0,
      updatedAt: t0,
    });
    const badSummary = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_bad_ts' })).body);
    const badRisk = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_bad_ts/risk' })).body);
    expect(badSummary.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(badSummary.currentRisk.evaluation.stale).toBe(true);
    expect(badSummary.currentRisk.evaluation.reasons).toContain('MISSING_SOURCE_FRESHNESS');
    expect(badSummary.trainASummary.ageMinutes).toBeNull();
    expect(badSummary.trainBSummary.ageMinutes).toBeNull();
    expect(badRisk.evaluation.level).toBe('UNKNOWN');
    expect(badRisk.evaluation.ageMinutesA).toBeUndefined();

    // RECORDED historical journey never becomes wall-clock stale even days later
    await repos.journeys.create({
      journeyId: 'j_rec_old',
      tokenHash: 'h_rec',
      trainANumber: '12367',
      trainADate: '2026-12-10',
      trainBNumber: '20801',
      trainBDate: '2026-12-10',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'RECORDED',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-10T18:00:00+05:30',
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'WATCH',
        reasons: ['WATCH_BUFFER_TIGHT'],
        dataLabel: 'RECORDED',
        evaluatedAt: '2026-12-10T17:27:48+05:30',
        sourceUpdatedAtA: '2026-12-10T17:28:00+05:30',
        sourceUpdatedAtB: '2026-12-10T17:28:00+05:30',
        stale: false,
      },
      createdAt: '2026-12-10T17:00:00+05:30',
      updatedAt: '2026-12-10T17:27:48+05:30',
    });
    apiClock = '2026-12-17T12:16:00+05:30';
    const recSum = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_rec_old' })).body);
    expect(recSum.currentRisk.evaluation.level).toBe('WATCH');
    expect(recSum.currentRisk.evaluation.stale).toBe(false);

    // Future sourceUpdatedAt -> FUTURE_SOURCE_TIMESTAMP; initial NOT_TRACKED_YET preserves non-stale UNKNOWN with null ages
    await repos.journeys.create({
      journeyId: 'j_future_ts',
      tokenHash: 'h_fut',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'SAFE', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'SAFE',
        reasons: ['SAFE_MARGIN'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        sourceUpdatedAtA: '2026-12-17T12:25:00+05:30',
        sourceUpdatedAtB: t0,
        stale: false,
      },
      createdAt: t0,
      updatedAt: t0,
    });
    apiClock = t0;
    const futSum = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_future_ts' })).body);
    expect(futSum.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(futSum.currentRisk.evaluation.stale).toBe(true);
    expect(futSum.currentRisk.evaluation.reasons).toContain('FUTURE_SOURCE_TIMESTAMP');

    await repos.journeys.create({
      journeyId: 'j_untracked',
      tokenHash: 'h_unt',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'UNKNOWN',
        reasons: ['NOT_TRACKED_YET'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        stale: false,
      },
      createdAt: t0,
      updatedAt: t0,
    });
    const untrackedSum = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_untracked' })).body);
    expect(untrackedSum.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(untrackedSum.currentRisk.evaluation.stale).toBe(false);
    expect(untrackedSum.trainASummary.ageMinutes).toBeNull();

    // Skewed repeated HTTP reads after stale expiry return identical deterministic evaluatedAt
    apiClock = '2026-12-17T12:16:00+05:30';
    const skewedSum = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}` })).body);
    apiClock = '2026-12-17T12:16:45+05:30';
    const skewedRisk = JSON.parse((await api({ httpMethod: 'GET', path: `/journeys/${created.journeyId}/risk` })).body);
    expect(skewedRisk.evaluation.evaluatedAt).toBe(skewedSum.currentRisk.evaluation.evaluatedAt);
    expect(skewedRisk.evaluation.level).toBe('UNKNOWN');
  });

  it('B7.6A Issue 1 & 2: recomputes post-arrival countdown, exact-zero, B7R-01, prediction expiry, tight transfer, and stale precedence without fabricating evaluatedAt', async () => {
    const repos = createInMemoryRepos();
    const tAccept = '2026-12-17T11:17:00+05:30';
    const baseEval = {
      level: 'SAFE' as const,
      transferState: 'ARRIVED_PROGRESS_UNKNOWN' as const,
      etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' as const },
      etdB: { at: '2026-12-17T11:18:00+05:30', provenance: 'predicted' as const },
      scheduledArrivalA: '2026-12-17T09:50:00+05:30',
      scheduledDepartureB: '2026-12-17T11:00:00+05:30',
      sourceUpdatedAtA: tAccept,
      sourceUpdatedAtB: tAccept,
      connectionGapMinutes: 78,
      availableMinutes: 78,
      timeUntilDepartureMinutes: 1,
      elapsedSinceArrivalMinutes: 77,
      marginMinutes: 53,
      tierBufferMinutes: 3,
      horizonBufferMinutes: 0,
      totalBufferMinutes: 3,
      pessimisticMarginMinutes: 50,
      reasons: ['BOTH_TRAINS_DELAYED' as const, 'TRANSFER_PROGRESS_UNKNOWN' as const, 'SAFE_MARGIN' as const],
      dataLabel: 'LIVE' as const,
      evaluatedAt: tAccept,
      ageMinutesA: 0,
      ageMinutesB: 0,
      stale: false,
    };

    await repos.journeys.create({
      journeyId: 'j_b76a_post',
      tokenHash: 'h_post',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T11:22:00+05:30',
      alertState: { confirmedLevel: 'SAFE', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: baseEval,
      lastCheckedAt: tAccept,
      createdAt: '2026-12-17T09:00:00+05:30',
      updatedAt: tAccept,
    });

    let apiClock = '2026-12-17T11:18:00+05:30';
    const api = createApiHandler({ repos, nowIso: () => apiClock, allowSimulatedFallback: false });

    // Exact-zero boundary (11:18): due now, still SAFE, timeUntilDepartureMinutes === 0
    const sZero = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_post' })).body);
    const rZero = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_post/risk' })).body);
    expect(sZero.currentRisk.evaluation.level).toBe('SAFE');
    expect(sZero.currentRisk.evaluation.timeUntilDepartureMinutes).toBe(0);
    expect(sZero.currentRisk.explanation.en).toContain('due now');
    expect(rZero.evaluation.level).toBe('SAFE');
    expect(rZero.evaluation.evaluatedAt).toBe(tAccept);
    expect(rZero.evaluation.projectedAt).toBe(apiClock);

    // 11:20 (past predicted departure, fresh source): B7R-01 UNKNOWN DEPARTURE_DUE_UNCONFIRMED across summary & /risk
    apiClock = '2026-12-17T11:20:00+05:30';
    const s20 = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_post' })).body);
    const r20 = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_post/risk' })).body);
    expect(s20.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(s20.currentRisk.evaluation.stale).toBe(false);
    expect(s20.currentRisk.evaluation.reasons).toContain('DEPARTURE_DUE_UNCONFIRMED');
    expect(s20.currentRisk.evaluation.reasons).toContain('BOTH_TRAINS_DELAYED');
    expect(s20.currentRisk.evaluation.timeUntilDepartureMinutes).toBe(-2);
    expect(s20.currentRisk.evaluation.evaluatedAt).toBe(tAccept);
    expect(s20.currentRisk.evaluation.projectedAt).toBe(apiClock);
    expect(s20.currentRisk.evaluation.assessmentAgeMinutesA).toBe(0);
    expect(s20.currentRisk.evaluation.ageMinutesA).toBe(3);
    expect(r20.evaluation.level).toBe('UNKNOWN');
    expect(r20.evaluation.timeUntilDepartureMinutes).toBe(-2);
    expect(r20.evaluation.evaluatedAt).toBe(tAccept);

    // 11:34 (17m stale AND 16m past prediction): STALE_DATA takes precedence over EXPIRED_PREDICTION
    apiClock = '2026-12-17T11:34:00+05:30';
    const rStale = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_post/risk' })).body);
    expect(rStale.evaluation.level).toBe('UNKNOWN');
    expect(rStale.evaluation.stale).toBe(true);
    expect(rStale.evaluation.reasons).toEqual(['STALE_DATA']);
    expect(rStale.evaluation.evaluatedAt).toBe(tAccept);

    // Fresh source (11:25) + expired predicted departure (11:18 read at 11:34): EXPIRED_PREDICTION (stale: false)
    await repos.journeys.create({
      journeyId: 'j_b76a_exp_pred',
      tokenHash: 'h_exp',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T11:30:00+05:30',
      alertState: { confirmedLevel: 'SAFE', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        ...baseEval,
        sourceUpdatedAtA: '2026-12-17T11:25:00+05:30',
        sourceUpdatedAtB: '2026-12-17T11:25:00+05:30',
        evaluatedAt: '2026-12-17T11:25:00+05:30',
      },
      createdAt: '2026-12-17T09:00:00+05:30',
      updatedAt: '2026-12-17T11:25:00+05:30',
    });
    const rExpPred = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_exp_pred/risk' })).body);
    expect(rExpPred.evaluation.level).toBe('UNKNOWN');
    expect(rExpPred.evaluation.stale).toBe(false);
    expect(rExpPred.evaluation.reasons).toEqual(['EXPIRED_PREDICTION']);
    expect(rExpPred.evaluation.evaluatedAt).toBe('2026-12-17T11:25:00+05:30');

    // Genuinely tight CRITICAL transfer remains CRITICAL even when overdue (within 15m prediction window)
    await repos.journeys.create({
      journeyId: 'j_b76a_tight',
      tokenHash: 'h_tight',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T11:22:00+05:30',
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        ...baseEval,
        level: 'CRITICAL',
        etaA: { at: '2026-12-17T11:05:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-17T11:18:00+05:30', provenance: 'predicted' },
        connectionGapMinutes: 13,
        availableMinutes: 13,
        marginMinutes: -12,
        pessimisticMarginMinutes: -15,
        reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'CRITICAL_MARGIN_NEGATIVE'],
      },
      createdAt: '2026-12-17T09:00:00+05:30',
      updatedAt: tAccept,
    });
    apiClock = '2026-12-17T11:20:00+05:30';
    const rTight = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76a_tight/risk' })).body);
    expect(rTight.evaluation.level).toBe('CRITICAL');
    expect(rTight.evaluation.timeUntilDepartureMinutes).toBe(-2);
  });

  it('B7.6A Issue 3 & 4: filters legacy rejected reasons while preserving legitimate silent entries, and paginates accepted history beyond 500 rejected rows with continuation cursors', async () => {
    const repos = createInMemoryRepos();
    const baseMs = Date.parse('2026-12-17T10:00:00+05:30');
    const ttl = Math.floor(baseMs / 1000) + 7 * 86400;
    await repos.journeys.create({
      journeyId: 'j_b76a_hist',
      tokenHash: 'h_hist',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T10:00:00+05:30',
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      createdAt: '2026-12-17T10:00:00+05:30',
      updatedAt: '2026-12-17T10:00:00+05:30',
    });

    const addRow = (offsetSec: number, decisionReason: string, level: 'SAFE' | 'WATCH' | 'MISSED' = 'SAFE', disp?: 'ACCEPTED' | 'REJECTED') => {
      const iso = new Date(baseMs + offsetSec * 1000).toISOString();
      return repos.risks.append(
        {
          journeyId: 'j_b76a_hist',
          evaluatedAt: iso,
          evaluation: { level, reasons: [], dataLabel: 'LIVE', evaluatedAt: iso, stale: false },
          decisionReason,
          ...(disp ? { assessmentDisposition: disp } : {}),
          notified: false,
        },
        ttl
      );
    };

    // Accepted at t+0s, legitimate silent legacy STEADY_SAFE at t+1s, legacy rejected without disposition at t+2s & t+3s, then 1050 REJECTED rows
    await addRow(0, 'MISSED_ESTIMATED_IMMEDIATE', 'MISSED', 'ACCEPTED');
    await addRow(1, 'STEADY_SAFE', 'SAFE');
    await addRow(2, 'CACHED_READ_NO_CLEARANCE', 'SAFE');
    await addRow(3, 'CACHED_READ_NO_ESTIMATED_MISS', 'MISSED');
    for (let i = 4; i <= 1053; i++) {
      await addRow(i, 'CACHED_READ_NO_CLEARANCE', 'SAFE', 'REJECTED');
    }

    const api = createApiHandler({
      repos,
      nowIso: () => '2026-12-17T12:00:00+05:30',
      allowSimulatedFallback: false,
    });

    // First bounded window (1000 raw items): empty items, explicit historyHasMore=true & historyNextCursor
    const p1Res = await api({
      httpMethod: 'GET',
      path: '/journeys/j_b76a_hist/history',
      queryStringParameters: { limit: '50' },
    });
    expect(p1Res.statusCode).toBe(200);
    const p1 = JSON.parse(p1Res.body) as {
      history: Array<{ decisionReason: string }>;
      historyHasMore: boolean;
      historyNextCursor?: string;
    };
    expect(p1.history).toEqual([]);
    expect(p1.historyHasMore).toBe(true);
    expect(p1.historyNextCursor).toBeTruthy();

    // Continuation cursor finds accepted MISSED + legitimate legacy STEADY_SAFE while excluding legacy rejected reasons
    const p2Res = await api({
      httpMethod: 'GET',
      path: '/journeys/j_b76a_hist/history',
      queryStringParameters: { limit: '50', cursor: p1.historyNextCursor! },
    });
    expect(p2Res.statusCode).toBe(200);
    const p2 = JSON.parse(p2Res.body) as {
      history: Array<{ decisionReason: string }>;
      historyHasMore: boolean;
    };
    expect(p2.history.map((h) => h.decisionReason)).toEqual([
      'MISSED_ESTIMATED_IMMEDIATE',
      'STEADY_SAFE',
    ]);
    expect(p2.historyHasMore).toBe(false);

    // Invalid cursor returns 400
    const badCursor = await api({
      httpMethod: 'GET',
      path: '/journeys/j_b76a_hist/history',
      queryStringParameters: { cursor: 'not_valid_cursor' },
    });
    expect(badCursor.statusCode).toBe(400);
  });

  it('B7.6B Part 2: preserves TRAIN_A_CANCELLED and observed RESOLVED_MISSED_CONFIRMED across 0m, 16m, 30m, 180m without exempting MISSED_ESTIMATED', async () => {
    const repos = createInMemoryRepos();
    const t0 = '2026-12-17T10:15:00+05:30';

    await repos.journeys.create({
      journeyId: 'j_b76b_cancel',
      tokenHash: 'h_cancel',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'UNKNOWN',
        etaA: { at: '2026-12-17T10:00:00+05:30', provenance: 'predicted' },
        etdB: { at: '2026-12-17T11:30:00+05:30', provenance: 'predicted' },
        sourceUpdatedAtA: t0,
        sourceUpdatedAtB: t0,
        availableMinutes: 90,
        marginMinutes: 65,
        reasons: ['TRAIN_A_CANCELLED'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        ageMinutesA: 0,
        ageMinutesB: 0,
        stale: false,
      },
      createdAt: t0,
      updatedAt: t0,
    });

    await repos.journeys.create({
      journeyId: 'j_b76b_missed_conf',
      tokenHash: 'h_mc',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      destinationStation: 'NDLS',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'RESOLVED_MISSED_CONFIRMED',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'MISSED', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'MISSED',
        missedCertainty: 'CONFIRMED',
        transferState: 'CONNECTING_DEPARTED',
        etaA: { at: '2026-12-17T10:15:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
        sourceUpdatedAtA: t0,
        sourceUpdatedAtB: t0,
        availableMinutes: -15,
        marginMinutes: -40,
        reasons: ['MISSED_CONFIRMED'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        ageMinutesA: 0,
        ageMinutesB: 0,
        stale: false,
      },
      closedAt: t0,
      createdAt: t0,
      updatedAt: t0,
    });

    await repos.journeys.create({
      journeyId: 'j_b76b_missed_est',
      tokenHash: 'h_me',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'LIVE',
      status: 'ACTIVE',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'MISSED', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: {
        level: 'MISSED',
        missedCertainty: 'ESTIMATED',
        transferState: 'CONNECTING_DEPARTED',
        etaA: { at: '2026-12-17T10:20:00+05:30', provenance: 'predicted' },
        etdB: { at: '2026-12-17T10:00:00+05:30', provenance: 'observed' },
        sourceUpdatedAtA: t0,
        sourceUpdatedAtB: t0,
        availableMinutes: -20,
        marginMinutes: -45,
        reasons: ['MISSED_ESTIMATED'],
        dataLabel: 'LIVE',
        evaluatedAt: t0,
        ageMinutesA: 0,
        ageMinutesB: 0,
        stale: false,
      },
      createdAt: t0,
      updatedAt: t0,
    });

    let apiClock = t0;
    const api = createApiHandler({ repos, nowIso: () => apiClock, allowSimulatedFallback: false });

    for (const offsetMin of [0, 16, 30, 180]) {
      apiClock = new Date(Date.parse(t0) + offsetMin * 60_000).toISOString();

      const cSum = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76b_cancel' })).body);
      expect(cSum.currentRisk.evaluation.level).toBe('UNKNOWN');
      expect(cSum.currentRisk.evaluation.reasons).toContain('TRAIN_A_CANCELLED');
      expect(cSum.currentRisk.evaluation.stale).toBe(offsetMin > 15);
      expect(cSum.trainASummary.ageMinutes).toBe(offsetMin);

      const mSum = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76b_missed_conf' })).body);
      const mRisk = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76b_missed_conf/risk' })).body);
      expect(mSum.currentRisk.evaluation.level).toBe('MISSED');
      expect(mSum.currentRisk.evaluation.missedCertainty).toBe('CONFIRMED');
      expect(mSum.currentRisk.evaluation.reasons).toContain('MISSED_CONFIRMED');
      expect(mSum.currentRisk.evaluation.stale).toBe(false);
      expect(mSum.trainASummary.ageMinutes).toBe(offsetMin);
      expect(mRisk.evaluation.level).toBe('MISSED');
      expect(mRisk.evaluation.missedCertainty).toBe('CONFIRMED');

      // Estimated miss MUST fail closed past 15m (never converted to confirmed miss)
      const estRisk = JSON.parse((await api({ httpMethod: 'GET', path: '/journeys/j_b76b_missed_est/risk' })).body);
      if (offsetMin === 0) {
        expect(estRisk.evaluation.level).toBe('MISSED');
        expect(estRisk.evaluation.missedCertainty).toBe('ESTIMATED');
      } else {
        expect(estRisk.evaluation.level).toBe('UNKNOWN');
        expect(estRisk.evaluation.stale).toBe(true);
        expect(estRisk.evaluation.reasons).toContain('STALE_DATA');
      }
    }

    // Alternatives eligibility within 180m for RESOLVED_MISSED_CONFIRMED
    const jMc = (await repos.journeys.getById('j_b76b_missed_conf'))!;
    const alt180 = await getJourneyAlternatives(jMc, repos, {
      nowIso: '2026-12-17T13:15:00+05:30',
      alternativesProviders: {
        LIVE: {
          label: 'LIVE',
          async fetchCandidates() {
            return {
              fetchedAt: '2026-12-17T13:15:00+05:30',
              upstreamRequests: 0,
              candidates: [
                {
                  trainNumber: '12309',
                  departureAt: '2026-12-17T15:00:00+05:30',
                  departureProvenance: 'predicted',
                  fromStation: 'PNBE',
                  toStation: 'NDLS',
                  boardingDate: '2026-12-17',
                  dataLabel: 'LIVE',
                },
              ],
            };
          },
        },
      },
    });
    expect(alt180.availability).toBe('OK');
    expect(alt180.basis?.anchor).toBe('NOW');
  });
});
