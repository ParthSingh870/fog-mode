import type {
  AckRecord,
  DashboardNotificationRecord,
  DataLabel,
  NotificationRecord,
  RiskLevel,
  TrainSnapshot,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { acknowledgeJourney, createJourney } from '../services/journeyService';
import { runMonitorTick } from '../services/monitorService';
import { ScenarioProvider, SnapshotCoordinator } from '../services/snapshotProviders';

export interface DemoScenarioStepResult {
  step: number;
  labelName: string;
  simulatedNow: string;
  evaluatedLevel: RiskLevel | undefined;
  confirmedLevel: RiskLevel | undefined;
  episodeId?: string;
  decisionReason?: string;
  label: DataLabel | undefined;
  intentsClaimed: number;
  outboxSentCount: number;
  skippedDuplicateCount: number;
}

export interface DemoScenarioRunResult {
  journeyId: string;
  steps: DemoScenarioStepResult[];
  persistedHistoryCount: number;
  persistedLevels: RiskLevel[];
  notifications: NotificationRecord[];
  dashboardNotifications: DashboardNotificationRecord[];
  ack: AckRecord | null;
}

/**
 * Generates causally consistent SIMULATED frames demonstrating the complete Phase 4A
 * Alert Policy & Outbox lifecycle for Train 99201 -> 99202 at PNBE (25-min transfer):
 *
 * 0. 16:50 (fresh)  -> SAFE
 * 1. 16:53 (fresh)  -> WATCH #1 (no alert yet, pendingWatchCount=1)
 * 2. 16:55 (CACHED, src=16:53 unchanged) -> WATCH (must NOT confirm!)
 * 3. 16:57 (fresh)  -> WATCH #2 -> CONFIRMED WATCH in ep_1 (notifies)
 * 4. 16:59 (fresh)  -> AT_RISK #1 (no alert yet, pendingAtRiskCount=1)
 * 5. 17:01 (fresh)  -> AT_RISK #2 -> CONFIRMED AT_RISK in ep_1 (escalates bypassing cooldown)
 * 6. 17:03 (fresh)  -> CRITICAL immediate in ep_1 (notifies immediately)
 *    (+ duplicate logical tick replay for 17:03 -> deduped, 0 intents)
 *    (+ passenger ACK CRITICAL at 17:04 -> SK=ACK stored, monitoring stays ACTIVE)
 * 7. 17:09 (fresh)  -> CRITICAL -> suppressed by ACK (no reminder sent)
 * 8. 17:11 (fresh)  -> SAFE #1 recovery (temporary improvement suppressed, pendingRecoveryCount=1)
 * 9. 17:13 (fresh)  -> SAFE #2 -> CONFIRMED RECOVERY -> closes ep_1, emits RECOVERY notice
 * 10. 17:15 (fresh) -> WATCH #1 in post-recovery state
 * 11. 17:17 (fresh) -> WATCH #2 -> CONFIRMED WATCH in ep_2 (not suppressed by ep_1 or ep_1 ACK!)
 */
export function createDemoScenarioFrames(): Array<{
  name: string;
  simulatedNowIso: string;
  snapshots: Record<string, TrainSnapshot>;
}> {
  const trainANumber = '99201';
  const trainBNumber = '99202';
  const startDate = '2026-12-17';
  const scheduledArrivalA = '2026-12-17T16:48:00+05:30';
  const scheduledDepartureB = '2026-12-17T17:30:00+05:30';
  const observedArrivalA = '2026-12-17T16:50:00+05:30';

  const makePair = (
    simNow: string,
    sourceUpdatedAt: string,
    predictedDepB: string
  ): Record<string, TrainSnapshot> => ({
    '99201#2026-12-17': {
      trainNumber: trainANumber,
      startDate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: scheduledArrivalA,
          arrival: { at: observedArrivalA, provenance: 'observed' },
        },
      ],
      sourceUpdatedAt,
      fetchedAt: simNow,
      label: 'SIMULATED',
      source: 'simulated',
    },
    '99202#2026-12-17': {
      trainNumber: trainBNumber,
      startDate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: scheduledDepartureB,
          departure: { at: predictedDepB, provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt,
      fetchedAt: simNow,
      label: 'SIMULATED',
      source: 'simulated',
    },
  });

  return [
    {
      name: 'SAFE_BASELINE',
      simulatedNowIso: '2026-12-17T16:50:00+05:30',
      snapshots: makePair(
        '2026-12-17T16:50:00+05:30',
        '2026-12-17T16:50:00+05:30',
        '2026-12-17T17:53:00+05:30'
      ),
    },
    {
      name: 'WATCH_FIRST_FRESH',
      simulatedNowIso: '2026-12-17T16:53:00+05:30',
      snapshots: makePair(
        '2026-12-17T16:53:00+05:30',
        '2026-12-17T16:53:00+05:30',
        '2026-12-17T17:44:00+05:30'
      ),
    },
    {
      name: 'WATCH_CACHED_IGNORED',
      simulatedNowIso: '2026-12-17T16:55:00+05:30',
      snapshots: makePair(
        '2026-12-17T16:55:00+05:30',
        '2026-12-17T16:53:00+05:30',
        '2026-12-17T17:44:00+05:30'
      ),
    },
    {
      name: 'WATCH_SECOND_CONFIRMED_EP1',
      simulatedNowIso: '2026-12-17T16:57:00+05:30',
      snapshots: makePair(
        '2026-12-17T16:57:00+05:30',
        '2026-12-17T16:57:00+05:30',
        '2026-12-17T17:42:00+05:30'
      ),
    },
    {
      name: 'AT_RISK_FIRST_FRESH',
      simulatedNowIso: '2026-12-17T16:59:00+05:30',
      snapshots: makePair(
        '2026-12-17T16:59:00+05:30',
        '2026-12-17T16:59:00+05:30',
        '2026-12-17T17:21:00+05:30'
      ),
    },
    {
      name: 'AT_RISK_SECOND_CONFIRMED_EP1',
      simulatedNowIso: '2026-12-17T17:01:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:01:00+05:30',
        '2026-12-17T17:01:00+05:30',
        '2026-12-17T17:20:00+05:30'
      ),
    },
    {
      name: 'CRITICAL_IMMEDIATE_EP1',
      simulatedNowIso: '2026-12-17T17:03:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:03:00+05:30',
        '2026-12-17T17:03:00+05:30',
        '2026-12-17T17:12:00+05:30'
      ),
    },
    {
      name: 'CRITICAL_AFTER_ACK_SUPPRESSED',
      simulatedNowIso: '2026-12-17T17:09:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:09:00+05:30',
        '2026-12-17T17:09:00+05:30',
        '2026-12-17T17:14:00+05:30'
      ),
    },
    {
      name: 'SAFE_RECOVERY_FIRST_FRESH',
      simulatedNowIso: '2026-12-17T17:11:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:11:00+05:30',
        '2026-12-17T17:11:00+05:30',
        '2026-12-17T17:58:00+05:30'
      ),
    },
    {
      name: 'SAFE_RECOVERY_CONFIRMED_EP1',
      simulatedNowIso: '2026-12-17T17:13:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:13:00+05:30',
        '2026-12-17T17:13:00+05:30',
        '2026-12-17T18:00:00+05:30'
      ),
    },
    {
      name: 'WATCH_SECOND_EPISODE_FIRST_FRESH',
      simulatedNowIso: '2026-12-17T17:15:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:15:00+05:30',
        '2026-12-17T17:15:00+05:30',
        '2026-12-17T17:43:00+05:30'
      ),
    },
    {
      name: 'WATCH_SECOND_EPISODE_CONFIRMED_EP2',
      simulatedNowIso: '2026-12-17T17:17:00+05:30',
      snapshots: makePair(
        '2026-12-17T17:17:00+05:30',
        '2026-12-17T17:17:00+05:30',
        '2026-12-17T17:43:00+05:30'
      ),
    },
  ];
}

export const EXPECTED_DEMO_SCENARIO_LEVELS: readonly RiskLevel[] = [
  'SAFE',
  'WATCH',
  'WATCH',
  'WATCH',
  'AT_RISK',
  'AT_RISK',
  'CRITICAL',
  'CRITICAL',
  'SAFE',
  'SAFE',
  'WATCH',
  'WATCH',
];

async function forceDueForDemoStep(
  repos: RepoBundle,
  journeyId: string,
  simNow: string
): Promise<void> {
  const currentJourney = await repos.journeys.getById(journeyId);
  if (!currentJourney || currentJourney.status !== 'ACTIVE') return;
  if (Date.parse(currentJourney.nextCheckAt) <= Date.parse(simNow)) return;

  const lease = await repos.journeys.claimLease(
    journeyId,
    'demo-frame-advancer',
    currentJourney.nextCheckAt,
    new Date(Date.parse(currentJourney.nextCheckAt) + 30_000).toISOString()
  );
  if (lease) {
    await repos.journeys.updateAfterEvaluation(journeyId, {
      leaseToken: lease,
      nowIso: currentJourney.nextCheckAt,
      alertState: currentJourney.alertState,
      lastRisk: currentJourney.lastRisk!,
      nextCheckAt: simNow,
      updatedAt: simNow,
    });
  }
}

/**
 * Executes the Phase 4A SIMULATED policy + outbox + ACK + recovery + ep_2 scenario
 * against an isolated repo bundle.
 */
export async function runDemoScenario(
  repos: RepoBundle,
  options: { isShuttingDown?: () => boolean; logStep?: (step: DemoScenarioStepResult) => void } = {}
): Promise<DemoScenarioRunResult> {
  const frames = createDemoScenarioFrames();
  const scenario = new ScenarioProvider(frames);
  const coordinator = new SnapshotCoordinator(repos.snapshots, scenario, 300);

  const created = await createJourney(
    {
      trainANumber: '99201',
      trainADate: '2026-12-17',
      trainBNumber: '99202',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      profilePreset: 'luggage',
      dataMode: 'SIMULATED',
    },
    repos,
    { nowIso: scenario.currentSimulatedNowIso() }
  );

  const steps: DemoScenarioStepResult[] = [];
  do {
    const idx = scenario.currentStep();
    const frame = frames[idx]!;
    const simNow = scenario.currentSimulatedNowIso();

    await forceDueForDemoStep(repos, created.journeyId, simNow);

    const summary = await runMonitorTick(
      { scheduledAt: simNow },
      {
        repos,
        coordinator,
        workerId: 'demo-scenario-worker',
        nowIso: () => simNow,
        bypassSnapshotCache: true,
      }
    );

    if (summary.failedCount > 0) {
      throw new Error(`Demo scenario step ${idx} reported failedCount=${summary.failedCount}`);
    }

    let dupCount = summary.skippedDuplicateOrStaleCount;

    // Immediately verify duplicate logical tick replay & user ACK after CRITICAL_IMMEDIATE_EP1
    if (frame.name === 'CRITICAL_IMMEDIATE_EP1') {
      await forceDueForDemoStep(repos, created.journeyId, simNow);
      const dupSummary = await runMonitorTick(
        { scheduledAt: simNow },
        {
          repos,
          coordinator,
          workerId: 'demo-scenario-worker',
          nowIso: () => '2026-12-17T17:03:20+05:30',
          bypassSnapshotCache: true,
        }
      );
      dupCount += dupSummary.skippedDuplicateOrStaleCount;

      const afterCrit = await repos.journeys.getById(created.journeyId);
      if (afterCrit) {
        await acknowledgeJourney(
          afterCrit,
          { level: 'CRITICAL', episodeId: 'ep_1' },
          repos,
          { nowIso: '2026-12-17T17:04:00+05:30' }
        );
      }
    }

    const updated = await repos.journeys.getById(created.journeyId);
    const historySoFar = await repos.risks.listByJourney(
      created.journeyId,
      30,
      Math.floor(Date.parse(simNow) / 1000)
    );
    const latestHistory = historySoFar[historySoFar.length - 1];

    const stepRes: DemoScenarioStepResult = {
      step: idx,
      labelName: frame.name,
      simulatedNow: simNow,
      evaluatedLevel: updated?.lastRisk?.level,
      confirmedLevel: updated?.alertState.confirmedLevel,
      episodeId: updated?.alertState.episodeActive
        ? updated.alertState.episodeId
        : undefined,
      decisionReason: latestHistory?.decisionReason,
      label: updated?.lastRisk?.dataLabel,
      intentsClaimed: summary.intentsClaimedCount,
      outboxSentCount: summary.outboxSummary?.sentCount ?? 0,
      skippedDuplicateCount: dupCount,
    };
    steps.push(stepRes);
    options.logStep?.(stepRes);
  } while (!(options.isShuttingDown?.()) && scenario.advance());

  const lastFrameEpoch =
    Math.floor(Date.parse('2026-12-17T17:17:00+05:30') / 1000) + 60;
  const [history, notifications, dash, ack] = await Promise.all([
    repos.risks.listByJourney(created.journeyId, 50, lastFrameEpoch),
    repos.notifications.listByJourney(created.journeyId),
    repos.notifications.listDashboardNotifications(created.journeyId, 50),
    repos.ack.get(created.journeyId),
  ]);
  const persistedLevels = history.map((h) => h.evaluation.level);

  return {
    journeyId: created.journeyId,
    steps,
    persistedHistoryCount: history.length,
    persistedLevels,
    notifications,
    dashboardNotifications: dash.items,
    ack,
  };
}
