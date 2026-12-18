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
});
