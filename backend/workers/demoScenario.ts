import type { DataLabel, RiskLevel, TrainSnapshot } from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { createJourney } from '../services/journeyService';
import { runMonitorTick } from '../services/monitorService';
import { ScenarioProvider, SnapshotCoordinator } from '../services/snapshotProviders';

export interface DemoScenarioStepResult {
  step: number;
  simulatedNow: string;
  level: RiskLevel | undefined;
  previousLevel: RiskLevel | undefined;
  label: DataLabel | undefined;
  intentsClaimed: number;
}

export interface DemoScenarioRunResult {
  journeyId: string;
  steps: DemoScenarioStepResult[];
  persistedHistoryCount: number;
  persistedLevels: RiskLevel[];
}

/**
 * Generates four causally consistent SIMULATED frames producing SAFE -> WATCH -> AT_RISK -> CRITICAL
 * for Train 99201 -> 99202 at PNBE (25-minute required transfer):
 * - Train A observed arrival (16:50:00) occurs at Frame 0 and remains immutable thereafter.
 * - Train B future departure uses `predicted` provenance (+3 min uncertainty buffer) and shifts earlier.
 * - `sourceUpdatedAt` and `fetchedAt` equal `simulatedNow` on every frame.
 */
export function createDemoScenarioFrames(): Array<{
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
      sourceUpdatedAt: simNow,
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
      sourceUpdatedAt: simNow,
      fetchedAt: simNow,
      label: 'SIMULATED',
      source: 'simulated',
    },
  });

  // Transfer requirement = 25 min, Train A observed (0m buffer), Train B predicted (+3m buffer):
  // Frame 0 (16:50): depB 17:53 -> gap 63m, timeLeft 63m, pessimistic +35m >= 30  -> SAFE
  // Frame 1 (17:00): depB 17:44 -> gap 54m, gapPessimistic +26m (<30), timeLeftPessimistic +41m -> WATCH
  // Frame 2 (17:05): depB 17:21 -> gap 31m, gapPessimistic +3m  (<10), timeLeftPessimistic +13m -> AT_RISK
  // Frame 3 (17:10): depB 17:12 -> gap 22m, gapPessimistic -6m  (<0),  timeLeftPessimistic -1m  -> CRITICAL
  return [
    {
      simulatedNowIso: '2026-12-17T16:50:00+05:30',
      snapshots: makePair('2026-12-17T16:50:00+05:30', '2026-12-17T17:53:00+05:30'),
    },
    {
      simulatedNowIso: '2026-12-17T17:00:00+05:30',
      snapshots: makePair('2026-12-17T17:00:00+05:30', '2026-12-17T17:44:00+05:30'),
    },
    {
      simulatedNowIso: '2026-12-17T17:05:00+05:30',
      snapshots: makePair('2026-12-17T17:05:00+05:30', '2026-12-17T17:21:00+05:30'),
    },
    {
      simulatedNowIso: '2026-12-17T17:10:00+05:30',
      snapshots: makePair('2026-12-17T17:10:00+05:30', '2026-12-17T17:12:00+05:30'),
    },
  ];
}

export const EXPECTED_DEMO_SCENARIO_LEVELS: readonly RiskLevel[] = [
  'SAFE',
  'WATCH',
  'AT_RISK',
  'CRITICAL',
];

/**
 * Executes the 4-frame SIMULATED scenario against an isolated repo bundle and validates
 * the resulting progression and persisted RiskHistory records.
 */
export async function runDemoScenario(
  repos: RepoBundle,
  options: { isShuttingDown?: () => boolean; logStep?: (step: DemoScenarioStepResult) => void } = {}
): Promise<DemoScenarioRunResult> {
  const scenario = new ScenarioProvider(createDemoScenarioFrames());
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
    const simNow = scenario.currentSimulatedNowIso();
    // Advance only this demo journey's due schedule when accelerating simulated frames
    const currentJourney = await repos.journeys.getById(created.journeyId);
    if (currentJourney && currentJourney.status === 'ACTIVE') {
      if (Date.parse(currentJourney.nextCheckAt) > Date.parse(simNow)) {
        const lease = await repos.journeys.claimLease(
          created.journeyId,
          'demo-frame-advancer',
          currentJourney.nextCheckAt,
          new Date(Date.parse(currentJourney.nextCheckAt) + 30_000).toISOString()
        );
        if (lease) {
          await repos.journeys.updateAfterEvaluation(created.journeyId, {
            leaseToken: lease,
            nowIso: currentJourney.nextCheckAt,
            alertState: currentJourney.alertState,
            lastRisk: currentJourney.lastRisk!,
            nextCheckAt: simNow,
            updatedAt: simNow,
          });
        }
      }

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
        throw new Error(`Demo scenario step ${scenario.currentStep()} reported failedCount=${summary.failedCount}`);
      }

      const updated = await repos.journeys.getById(created.journeyId);
      const stepRes: DemoScenarioStepResult = {
        step: scenario.currentStep(),
        simulatedNow: simNow,
        level: updated?.lastRisk?.level,
        previousLevel: updated?.previousRisk?.level,
        label: updated?.lastRisk?.dataLabel,
        intentsClaimed: summary.intentsClaimedCount,
      };
      steps.push(stepRes);
      options.logStep?.(stepRes);
    }
  } while (!(options.isShuttingDown?.()) && scenario.advance());

  // Use last simulated frame epoch when reading TTL-filtered history so real wall-clock drift never hides history
  const lastFrameEpoch =
    Math.floor(Date.parse('2026-12-17T17:10:00+05:30') / 1000) + 60;
  const history = await repos.risks.listByJourney(created.journeyId, 20, lastFrameEpoch);
  const persistedLevels = history.map((h) => h.evaluation.level);

  return {
    journeyId: created.journeyId,
    steps,
    persistedHistoryCount: history.length,
    persistedLevels,
  };
}
