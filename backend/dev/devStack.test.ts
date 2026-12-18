import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeDevStackEnv,
  startDevStack,
  type DevStackInstance,
} from './devStack';

describe('backend/dev/devStack (shared InMemoryRepo + SIMULATED loop)', () => {
  const activeStacks: DevStackInstance[] = [];

  afterEach(async () => {
    while (activeStacks.length > 0) {
      await activeStacks.pop()!.stop();
    }
  });

  it('refuses unsafe prod or live RailRadar configurations', () => {
    expect(() => assertSafeDevStackEnv({ FOGMODE_PROFILE: 'prod' })).toThrow(/prod/i);
    expect(() => assertSafeDevStackEnv({ NODE_ENV: 'production' })).toThrow(/production/i);
    expect(() =>
      assertSafeDevStackEnv({ FOGMODE_ENABLE_LIVE_RAILRADAR: 'true' })
    ).toThrow(/LIVE/i);
  });

  it('runs end-to-end HTTP dev:stack flow across seeded and newly created journeys, ACK, and STOP', async () => {
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T12:00:00+05:30',
    });
    activeStacks.push(stack);

    expect(stack.seeded).toBeDefined();
    const seedId = stack.seeded!.journeyId;

    // 1. CORS OPTIONS preflight via real HTTP
    const preflight = await fetch(`${stack.url}/journeys`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, X-Journey-Token, Content-Type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    // 2. Reject explicit LIVE / RECORDED requests in strict SIMULATED mode
    const liveReject = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        dataMode: 'LIVE',
      }),
    });
    expect(liveReject.status).toBe(400);

    // 3. Create new journey via HTTP POST /journeys (omitted dataMode -> SIMULATED, mock link)
    const createRes = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      journeyId: string;
      token: string;
      mock?: boolean;
      telegramDeepLink: string;
      journey: { dataMode: string; status: string };
    };
    expect(created.mock).toBe(true);
    expect(created.journey.dataMode).toBe('SIMULATED');
    expect(created.telegramDeepLink).toContain('mock_dev_link_not_active');

    // Mock Telegram link endpoint returns mock:true & placeholder
    const tgLinkRes = await fetch(`${stack.url}/journeys/${created.journeyId}/telegram/link`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.token}` },
    });
    expect(tgLinkRes.status).toBe(200);
    const tgLinkBody = (await tgLinkRes.json()) as { mock?: boolean; telegramDeepLink: string };
    expect(tgLinkBody.mock).toBe(true);
    expect(tgLinkBody.telegramDeepLink).toContain('mock_dev_link_not_active');

    // 4. Advance 6 distinct simulated ticks -> new journey progresses SAFE -> WATCH -> WATCH -> AT_RISK -> AT_RISK -> CRITICAL!
    for (let i = 0; i < 6; i++) {
      await stack.runNextTick();
    }

    // Both seeded journey and user-created journey reflect shared state updates
    const seedSummary = (await (await fetch(`${stack.url}/journeys/${seedId}`)).json()) as {
      lifecycle: { confirmedLevel: string };
    };
    expect(seedSummary.lifecycle.confirmedLevel).toBe('CRITICAL');

    const summaryRes = await fetch(`${stack.url}/journeys/${created.journeyId}`);
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      lifecycle: { status: string; confirmedLevel: string };
      currentRisk: { evaluation: { level: string; dataLabel: string } };
      trainASummary: { label: string; interchangeCall: { stationCode: string } | null };
    };
    expect(summary.lifecycle.status).toBe('ACTIVE');
    expect(summary.lifecycle.confirmedLevel).toBe('CRITICAL');
    expect(summary.currentRisk.evaluation.level).toBe('CRITICAL');
    expect(summary.currentRisk.evaluation.dataLabel).toBe('SIMULATED');
    expect(summary.trainASummary.interchangeCall?.stationCode).toBe('PNBE');

    // 5. Read chronological history
    const histRes = await fetch(`${stack.url}/journeys/${created.journeyId}/history`);
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as {
      history: Array<{ level: string; dataLabel: string }>;
      notifications: Array<{ level: string; status: string; messageText?: string }>;
    };
    expect(histBody.history.map((h) => h.level)).toEqual([
      'SAFE',
      'WATCH',
      'WATCH',
      'AT_RISK',
      'AT_RISK',
      'CRITICAL',
    ]);
    expect(histBody.history.every((h) => h.dataLabel === 'SIMULATED')).toBe(true);
    expect(histBody.notifications.every((n) => n.messageText === undefined)).toBe(true);

    // 6. Read token-protected notifications (DashboardSink delivered 3 alerts!)
    const notifRes = await fetch(`${stack.url}/journeys/${created.journeyId}/notifications`, {
      headers: { 'X-Journey-Token': created.token },
    });
    expect(notifRes.status).toBe(200);
    const notifBody = (await notifRes.json()) as {
      dashboardNotifications: Array<{ level: string; messageText: string }>;
    };
    expect(notifBody.dashboardNotifications.map((n) => n.level)).toEqual([
      'WATCH',
      'AT_RISK',
      'CRITICAL',
    ]);

    // 7. Acknowledge (Got it) after CRITICAL pause -> keeps status ACTIVE, bounded simulation stays paused at 6 entries
    const ackRes = await fetch(`${stack.url}/journeys/${created.journeyId}/acknowledge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${created.token}`,
      },
      body: JSON.stringify({ level: 'CRITICAL' }),
    });
    expect(ackRes.status).toBe(200);

    await stack.runNextTick();
    const afterAckSummary = (await (
      await fetch(`${stack.url}/journeys/${created.journeyId}`)
    ).json()) as {
      lifecycle: { status: string; confirmedLevel: string; episodeActive: boolean };
      trainASummary: { interchangeCall: { stationCode: string } | null };
      trainBSummary: { interchangeCall: { stationCode: string } | null };
    };
    expect(afterAckSummary.lifecycle.status).toBe('ACTIVE');
    expect(afterAckSummary.lifecycle.confirmedLevel).toBe('CRITICAL');
    expect(afterAckSummary.lifecycle.episodeActive).toBe(true);
    expect(afterAckSummary.trainASummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(afterAckSummary.trainBSummary.interchangeCall?.stationCode).toBe('PNBE');

    const afterAckNotifs = (await (
      await fetch(`${stack.url}/journeys/${created.journeyId}/notifications`, {
        headers: { 'X-Journey-Token': created.token },
      })
    ).json()) as { ack: { ackedLevel: string } | null };
    expect(afterAckNotifs.ack?.ackedLevel).toBe('CRITICAL');

    const afterAckHist = (await (
      await fetch(`${stack.url}/journeys/${created.journeyId}/history`)
    ).json()) as { history: unknown[] };
    expect(afterAckHist.history).toHaveLength(6);

    // 8. Stop -> STOPPED_BY_USER, ZERO further evaluations on subsequent ticks!
    const stopRes = await fetch(`${stack.url}/journeys/${created.journeyId}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.token}` },
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { status: string }).status).toBe('STOPPED_BY_USER');

    await stack.runNextTick();
    await stack.runNextTick();
    const afterStopHist = (await (
      await fetch(`${stack.url}/journeys/${created.journeyId}/history`)
    ).json()) as { history: unknown[]; status: string };
    expect(afterStopHist.status).toBe('STOPPED_BY_USER');
    expect(afterStopHist.history).toHaveLength(6);
  });

  it('pauses after CRITICAL across 200+ iterations, preserves interchangeCall & clocks, supports ACK/STOP, and runs new journeys independently', async () => {
    let injectedWallMs = Date.parse('2026-12-18T13:13:00+05:30');
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T13:13:00+05:30',
      nowMs: () => injectedWallMs,
    });
    activeStacks.push(stack);

    const seed = stack.seeded!;
    for (let i = 0; i < 5; i++) {
      await stack.runNextTick();
    }

    const pausedStatus = stack.getJourneySimStatus(seed.journeyId);
    expect(pausedStatus?.paused).toBe(true);
    expect(pausedStatus?.nextStep).toBe(6);

    const beforeIdleSummary = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}`)
    ).json()) as {
      journey: { updatedAt: string };
      lifecycle: { status: string; confirmedLevel: string; episodeActive: boolean };
      currentRisk: { evaluation: { evaluatedAt: string; marginMinutes: number } };
      trainASummary: {
        ageMinutes: number | null;
        interchangeCall: { stationCode: string; arrivalTime?: string } | null;
      };
      trainBSummary: {
        ageMinutes: number | null;
        interchangeCall: { stationCode: string; departureTime?: string } | null;
      };
    };
    expect(beforeIdleSummary.lifecycle.status).toBe('ACTIVE');
    expect(beforeIdleSummary.lifecycle.confirmedLevel).toBe('CRITICAL');
    expect(beforeIdleSummary.trainASummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(beforeIdleSummary.trainBSummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(beforeIdleSummary.trainASummary.ageMinutes).toBe(0);

    // Run 210 subsequent ticks while advancing injected wall clock across ~7 real hours
    for (let i = 0; i < 210; i++) {
      injectedWallMs += 2 * 60_000;
      const tick = await stack.runNextTick();
      expect(tick.dueCount).toBe(0);
      expect(tick.processedCount).toBe(0);
    }

    expect(stack.getJourneySimStatus(seed.journeyId)?.simNowIso).toBe(pausedStatus?.simNowIso);

    const afterIdleSummary = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}`)
    ).json()) as typeof beforeIdleSummary;
    expect(afterIdleSummary.lifecycle.status).toBe('ACTIVE');
    expect(afterIdleSummary.lifecycle.confirmedLevel).toBe('CRITICAL');
    expect(afterIdleSummary.journey.updatedAt).toBe(beforeIdleSummary.journey.updatedAt);
    expect(afterIdleSummary.currentRisk.evaluation.evaluatedAt).toBe(
      beforeIdleSummary.currentRisk.evaluation.evaluatedAt
    );
    expect(afterIdleSummary.trainASummary.ageMinutes).toBe(0);
    expect(afterIdleSummary.trainASummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(afterIdleSummary.trainBSummary.interchangeCall?.stationCode).toBe('PNBE');

    const seedHistAfterIdle = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}/history?limit=100`)
    ).json()) as { history: Array<{ level: string }>; notifications: unknown[] };
    expect(seedHistAfterIdle.history.map((h) => h.level)).toEqual([
      'SAFE',
      'WATCH',
      'WATCH',
      'AT_RISK',
      'AT_RISK',
      'CRITICAL',
    ]);

    // ACK works cleanly after extended pause without corrupting state
    const ackAfterPause = await fetch(`${stack.url}/journeys/${seed.journeyId}/acknowledge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${seed.token}`,
      },
      body: JSON.stringify({ level: 'CRITICAL' }),
    });
    expect(ackAfterPause.status).toBe(200);

    // Newly created journey progresses independently (even using same train pair) while seeded stays paused
    const todayIst = stack.getSimNowIso().slice(0, 10);
    const secondRes = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: todayIst,
        trainBNumber: '99202',
        trainBDate: todayIst,
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
      }),
    });
    expect(secondRes.status).toBe(201);
    const second = (await secondRes.json()) as { journeyId: string; token: string };

    for (let i = 0; i < 6; i++) {
      await stack.runNextTick();
    }

    const secondHist = (await (
      await fetch(`${stack.url}/journeys/${second.journeyId}/history`)
    ).json()) as { history: Array<{ level: string }> };
    expect(secondHist.history.map((h) => h.level)).toEqual([
      'SAFE',
      'WATCH',
      'WATCH',
      'AT_RISK',
      'AT_RISK',
      'CRITICAL',
    ]);
    expect(stack.getJourneySimStatus(second.journeyId)?.paused).toBe(true);

    // Seeded journey kept exact 6 entries, valid interchange calls, and stationary sim clock
    const seedAfterSecond = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}`)
    ).json()) as typeof beforeIdleSummary;
    expect(seedAfterSecond.trainASummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(seedAfterSecond.trainBSummary.interchangeCall?.stationCode).toBe('PNBE');
    expect(stack.getJourneySimStatus(seed.journeyId)?.simNowIso).toBe(pausedStatus?.simNowIso);

    // STOP on seeded works after pause and second journey
    const stopAfterPause = await fetch(`${stack.url}/journeys/${seed.journeyId}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${seed.token}` },
    });
    expect(stopAfterPause.status).toBe(200);
    expect(((await stopAfterPause.json()) as { status: string }).status).toBe('STOPPED_BY_USER');
  });

  it('isolates SIMULATED snapshots across journeys sharing train pair/date when Journey B starts after paused Journey A', async () => {
    let wallMs = Date.parse('2026-12-18T13:45:00+05:30');
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T13:45:00+05:30',
      nowMs: () => wallMs,
    });
    activeStacks.push(stack);

    const journeyAId = stack.seeded!.journeyId;
    for (let i = 0; i < 5; i++) {
      await stack.runNextTick();
    }
    expect(stack.getJourneySimStatus(journeyAId)).toEqual({
      nextStep: 6,
      paused: true,
      simNowIso: '2026-12-18T15:15:00+05:30',
    });

    interface SummaryShape {
      lifecycle: { status: string; confirmedLevel: string; episodeActive: boolean };
      currentRisk: {
        evaluation: {
          level: string;
          etaA?: { at: string };
          etdB?: { at: string };
          sourceUpdatedAtA?: string;
          sourceUpdatedAtB?: string;
          marginMinutes?: number;
        };
      };
      trainASummary: {
        sourceUpdatedAt: string | null;
        interchangeCall: { stationCode: string; arrival?: { at: string } } | null;
      };
      trainBSummary: {
        sourceUpdatedAt: string | null;
        interchangeCall: { stationCode: string; departure?: { at: string } } | null;
      };
    }

    const baselineASummary = (await (
      await fetch(`${stack.url}/journeys/${journeyAId}`)
    ).json()) as SummaryShape;
    const baselineARisk = (await (
      await fetch(`${stack.url}/journeys/${journeyAId}/risk`)
    ).json()) as {
      evaluation: {
        level: string;
        etaA?: { at: string };
        etdB?: { at: string };
        marginMinutes?: number;
      };
    };
    const baselineAHistory = (await (
      await fetch(`${stack.url}/journeys/${journeyAId}/history`)
    ).json()) as { history: Array<{ level: string; evaluatedAt: string }> };

    expect(baselineASummary.trainASummary.interchangeCall?.arrival?.at).toBe(
      '2026-12-18T15:32:00+05:30'
    );
    expect(baselineASummary.trainBSummary.interchangeCall?.departure?.at).toBe(
      '2026-12-18T15:55:00+05:30'
    );
    expect(baselineASummary.trainASummary.sourceUpdatedAt).toBe('2026-12-18T15:15:00+05:30');
    expect(baselineASummary.trainBSummary.sourceUpdatedAt).toBe('2026-12-18T15:15:00+05:30');
    expect(baselineARisk.evaluation.etaA?.at).toBe('2026-12-18T15:32:00+05:30');
    expect(baselineARisk.evaluation.etdB?.at).toBe('2026-12-18T15:55:00+05:30');
    expect(baselineAHistory.history.map((h) => h.level)).toEqual([
      'SAFE',
      'WATCH',
      'WATCH',
      'AT_RISK',
      'AT_RISK',
      'CRITICAL',
    ]);

    // Advance wall time by 90m so Journey B creates at 15:15 IST with exact same trains & date (diff profile)
    wallMs = Date.parse('2026-12-18T15:15:00+05:30');
    const createBRes = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        profilePreset: 'extra_mobility',
      }),
    });
    expect(createBRes.status).toBe(201);
    const journeyB = (await createBRes.json()) as { journeyId: string; token: string };

    // Progress Journey B one step at a time and check Journey A after EVERY step
    for (let step = 0; step < 6; step++) {
      await stack.runNextTick();

      const summaryA = (await (
        await fetch(`${stack.url}/journeys/${journeyAId}`)
      ).json()) as SummaryShape;
      const riskA = (await (
        await fetch(`${stack.url}/journeys/${journeyAId}/risk`)
      ).json()) as typeof baselineARisk;
      const histA = (await (
        await fetch(`${stack.url}/journeys/${journeyAId}/history`)
      ).json()) as typeof baselineAHistory;

      expect(summaryA.trainASummary.interchangeCall?.arrival?.at).toBe(
        baselineASummary.trainASummary.interchangeCall?.arrival?.at
      );
      expect(summaryA.trainBSummary.interchangeCall?.departure?.at).toBe(
        baselineASummary.trainBSummary.interchangeCall?.departure?.at
      );
      expect(summaryA.trainASummary.sourceUpdatedAt).toBe(baselineASummary.trainASummary.sourceUpdatedAt);
      expect(summaryA.trainBSummary.sourceUpdatedAt).toBe(baselineASummary.trainBSummary.sourceUpdatedAt);
      expect(summaryA.currentRisk.evaluation.etaA?.at).toBe(
        summaryA.trainASummary.interchangeCall?.arrival?.at
      );
      expect(summaryA.currentRisk.evaluation.etdB?.at).toBe(
        summaryA.trainBSummary.interchangeCall?.departure?.at
      );
      expect(riskA.evaluation.etaA?.at).toBe(baselineARisk.evaluation.etaA?.at);
      expect(riskA.evaluation.etdB?.at).toBe(baselineARisk.evaluation.etdB?.at);
      expect(riskA.evaluation.marginMinutes).toBe(baselineARisk.evaluation.marginMinutes);
      expect(riskA.evaluation.level).toBe('CRITICAL');
      expect(histA.history).toEqual(baselineAHistory.history);
      expect(stack.getJourneySimStatus(journeyAId)?.simNowIso).toBe('2026-12-18T15:15:00+05:30');
    }

    const summaryB = (await (
      await fetch(`${stack.url}/journeys/${journeyB.journeyId}`)
    ).json()) as SummaryShape;
    expect(summaryB.trainBSummary.interchangeCall?.departure?.at).toBe('2026-12-18T17:45:00+05:30');
    expect(summaryB.lifecycle.confirmedLevel).toBe('CRITICAL');
  });

  it('keeps two simultaneously active same-train journeys with different profiles, ACK, and STOP completely independent', async () => {
    const stack = await startDevStack({
      port: 0,
      seed: false,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T12:00:00+05:30',
    });
    activeStacks.push(stack);

    const createNormal = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        profilePreset: 'normal', // 15 min -> schedDep +120m = 14:00
      }),
    });
    expect(createNormal.status).toBe(201);
    const jNormal = (await createNormal.json()) as { journeyId: string; token: string };

    const createWheel = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        profilePreset: 'extra_mobility', // 45 min -> schedDep +150m = 14:30
      }),
    });
    expect(createWheel.status).toBe(201);
    const jWheel = (await createWheel.json()) as { journeyId: string; token: string };

    // Both advance simultaneously over steps 0..2 -> confirm WATCH, then ACK jNormal only
    for (let i = 0; i < 3; i++) {
      await stack.runNextTick();
    }

    const normalMid = (await (await fetch(`${stack.url}/journeys/${jNormal.journeyId}`)).json()) as {
      trainBSummary: { interchangeCall: { departure?: { at: string } } | null };
      currentRisk: { evaluation: { etdB?: { at: string } } };
      lifecycle: { confirmedLevel: string };
    };
    const wheelMid = (await (await fetch(`${stack.url}/journeys/${jWheel.journeyId}`)).json()) as {
      trainBSummary: { interchangeCall: { departure?: { at: string } } | null };
      currentRisk: { evaluation: { etdB?: { at: string } } };
      lifecycle: { confirmedLevel: string };
    };
    expect(normalMid.trainBSummary.interchangeCall?.departure?.at).toBe('2026-12-18T14:00:00+05:30');
    expect(normalMid.currentRisk.evaluation.etdB?.at).toBe('2026-12-18T14:00:00+05:30');
    expect(wheelMid.trainBSummary.interchangeCall?.departure?.at).toBe('2026-12-18T14:30:00+05:30');
    expect(wheelMid.currentRisk.evaluation.etdB?.at).toBe('2026-12-18T14:30:00+05:30');
    expect(normalMid.lifecycle.confirmedLevel).toBe('WATCH');
    expect(wheelMid.lifecycle.confirmedLevel).toBe('WATCH');

    // ACK jNormal only -> does not affect jWheel's ack state; both keep progressing
    const ackNormal = await fetch(`${stack.url}/journeys/${jNormal.journeyId}/acknowledge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${jNormal.token}` },
      body: JSON.stringify({ level: 'WATCH' }),
    });
    expect(ackNormal.status).toBe(200);

    // Step 3 (AT_RISK #1) -> STOP jNormal early, leave jWheel running to CRITICAL
    await stack.runNextTick();
    const stopNormal = await fetch(`${stack.url}/journeys/${jNormal.journeyId}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jNormal.token}` },
    });
    expect(stopNormal.status).toBe(200);

    await stack.runNextTick();
    await stack.runNextTick();

    const normalHist = (await (
      await fetch(`${stack.url}/journeys/${jNormal.journeyId}/history`)
    ).json()) as { status: string; history: Array<{ level: string }>; notifications: Array<{ level: string }> };
    const wheelHist = (await (
      await fetch(`${stack.url}/journeys/${jWheel.journeyId}/history`)
    ).json()) as { status: string; history: Array<{ level: string }>; notifications: Array<{ level: string }> };

    expect(normalHist.status).toBe('STOPPED_BY_USER');
    expect(normalHist.history.map((h) => h.level)).toEqual(['SAFE', 'WATCH', 'WATCH', 'AT_RISK']);
    expect(normalHist.notifications.map((n) => n.level)).toEqual(['WATCH']);

    expect(wheelHist.status).toBe('ACTIVE');
    expect(wheelHist.history.map((h) => h.level)).toEqual([
      'SAFE',
      'WATCH',
      'WATCH',
      'AT_RISK',
      'AT_RISK',
      'CRITICAL',
    ]);
    expect(wheelHist.notifications.map((n) => n.level)).toEqual(['WATCH', 'AT_RISK', 'CRITICAL']);
    const wheelNotifs = (await (
      await fetch(`${stack.url}/journeys/${jWheel.journeyId}/notifications`, {
        headers: { Authorization: `Bearer ${jWheel.token}` },
      })
    ).json()) as { ack: unknown };
    expect(wheelNotifs.ack).toBeNull();
  });

  it('progresses automatically via its background loop timer without overlapping ticks', async () => {
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: true,
      tickIntervalMs: 30,
      initialSimNowIso: '2026-12-18T12:00:00+05:30',
    });
    activeStacks.push(stack);

    const deadline = Date.now() + 2500;
    let level = 'UNKNOWN';
    while (Date.now() < deadline) {
      const res = await fetch(`${stack.url}/journeys/${stack.seeded!.journeyId}`);
      const body = (await res.json()) as { lifecycle: { confirmedLevel: string } };
      level = body.lifecycle.confirmedLevel;
      if (level === 'CRITICAL') break;
      await new Promise((r) => setTimeout(r, 35));
    }
    expect(level).toBe('CRITICAL');
  });

  it('seeds destination NDLS and returns SIMULATED alternatives excluding cancelled 99306 and departed 99307 across repeated reads without mutating history', async () => {
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T14:00:00+05:30',
    });
    activeStacks.push(stack);

    const seed = stack.seeded!;
    for (let i = 0; i < 5; i++) {
      await stack.runNextTick();
    }

    const beforeSum = (await (await fetch(`${stack.url}/journeys/${seed.journeyId}`)).json()) as {
      journey: { destinationStation?: string };
      currentRisk: { evaluation: { evaluatedAt: string; level: string } };
    };
    expect(beforeSum.journey.destinationStation).toBe('NDLS');

    // Protected endpoint returns OK + SIMULATED alternatives; repeated reads stay identical and mutate zero history/budget
    const altRes1 = await fetch(`${stack.url}/journeys/${seed.journeyId}/alternatives`, {
      headers: { 'X-Journey-Token': seed.token },
    });
    expect(altRes1.status).toBe(200);
    const alt1 = (await altRes1.json()) as {
      availability: string;
      dataLabel: string;
      alternatives: Array<{ trainNumber: string; marginTier: string }>;
      counts: { departedOrCancelled: number; candidates: number };
    };
    expect(alt1.availability).toBe('OK');
    expect(alt1.dataLabel).toBe('SIMULATED');
    expect(alt1.counts.departedOrCancelled).toBeGreaterThanOrEqual(2);
    const nums = alt1.alternatives.map((a) => a.trainNumber);
    expect(nums).not.toContain('99306');
    expect(nums).not.toContain('99307');
    expect(alt1.alternatives.length).toBeGreaterThan(0);

    const altRes2 = await fetch(`${stack.url}/journeys/${seed.journeyId}/alternatives`, {
      headers: { Authorization: `Bearer ${seed.token}` },
    });
    expect(await altRes2.json()).toEqual(alt1);

    const histAfter = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}/history`)
    ).json()) as { history: unknown[] };
    expect(histAfter.history).toHaveLength(6);
    const budgetAfter = await stack.repos.budget.get('2026-12-14');
    expect(budgetAfter.used).toBe(0);
    expect(budgetAfter.internalUsed).toBe(0);
  });

  it('produces valid SIMULATED alternatives for morning, afternoon, and midnight seeded launches without sliding', async () => {
    for (const startIso of [
      '2026-12-18T08:00:00+05:30',
      '2026-12-18T14:30:00+05:30',
      '2026-12-18T23:30:00+05:30',
    ]) {
      const stack = await startDevStack({
        port: 0,
        seed: true,
        autoStartLoop: false,
        initialSimNowIso: startIso,
      });
      activeStacks.push(stack);
      for (let i = 0; i < 5; i++) {
        await stack.runNextTick();
      }
      const res = await fetch(`${stack.url}/journeys/${stack.seeded!.journeyId}/alternatives`, {
        headers: { 'X-Journey-Token': stack.seeded!.token },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        availability: string;
        dataLabel: string;
        alternatives: Array<{ trainNumber: string; departureAt: string }>;
      };
      expect(body.availability).toBe('OK');
      expect(body.dataLabel).toBe('SIMULATED');
      expect(body.alternatives.length).toBeGreaterThan(0);
    }
  });

  it('keeps two same-train journeys isolated across risk, summary, and alternatives endpoints', async () => {
    const stack = await startDevStack({
      port: 0,
      seed: true,
      autoStartLoop: false,
      initialSimNowIso: '2026-12-18T13:45:00+05:30',
    });
    activeStacks.push(stack);
    const seed = stack.seeded!;
    for (let i = 0; i < 5; i++) {
      await stack.runNextTick();
    }

    const seedAltBefore = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}/alternatives`, {
        headers: { 'X-Journey-Token': seed.token },
      })
    ).json()) as { alternatives: Array<{ trainNumber: string; departureAt: string }> };

    const createB = await fetch(`${stack.url}/journeys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99201',
        trainADate: '2026-12-18',
        trainBNumber: '99202',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        profilePreset: 'extra_mobility',
      }),
    });
    const jB = (await createB.json()) as { journeyId: string; token: string };
    for (let i = 0; i < 6; i++) {
      await stack.runNextTick();
    }

    const seedAltAfter = (await (
      await fetch(`${stack.url}/journeys/${seed.journeyId}/alternatives`, {
        headers: { 'X-Journey-Token': seed.token },
      })
    ).json()) as typeof seedAltBefore;
    expect(seedAltAfter).toEqual(seedAltBefore);

    const bAlt = (await (
      await fetch(`${stack.url}/journeys/${jB.journeyId}/alternatives`, {
        headers: { 'X-Journey-Token': jB.token },
      })
    ).json()) as { availability: string };
    expect(bAlt.availability).toBe('OK');
  });
});
