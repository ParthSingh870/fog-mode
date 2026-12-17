import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createInMemoryRepos, type RepoBundle } from '../repositories/inMemoryRepo';
import { runMonitorTick } from '../services/monitorService';
import { SimulatedProvider, SnapshotCoordinator } from '../services/snapshotProviders';
import { EXPECTED_DEMO_SCENARIO_LEVELS, runDemoScenario } from './demoScenario';

async function main(): Promise<void> {
  const runScenario = process.argv.includes('--scenario');
  const useMemoryStorage =
    process.argv.includes('--storage=memory') ||
    (process.argv.includes('--storage') &&
      process.argv[process.argv.indexOf('--storage') + 1] === 'memory') ||
    process.env.FOGMODE_STORAGE === 'memory';
  const runOnce = process.argv.includes('--once');
  const intervalMs = Number(process.env.DEMO_POLL_INTERVAL_MS ?? 5000);

  let shuttingDown = false;
  const onSignal = (sig: string) => {
    shuttingDown = true;
    console.log(`Received ${sig}; stopping demo monitor after current cycle...`);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  if (runScenario) {
    // Always run --scenario in an isolated temporary DynamoDB table (or in-memory), never FogMode!
    let tempTableName: string | undefined;
    let cleanupClient: ReturnType<typeof createDynamoClients>['baseClient'] | undefined;
    let repos: RepoBundle;

    if (useMemoryStorage) {
      repos = createInMemoryRepos();
      console.log('Demo scenario storage: in-memory (isolated)');
    } else {
      const requestedTable = (process.env.DEMO_TABLE_NAME ?? '').trim();
      if (requestedTable === 'FogMode') {
        throw new Error('Refusing to run demo:monitor --scenario against persistent FogMode table.');
      }
      tempTableName = requestedTable || `FogMode_demo_${Date.now()}_${randomUUID().slice(0, 6)}`;
      const { baseClient, docClient } = createDynamoClients({
        endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
      });
      cleanupClient = baseClient;
      await ensureFogModeTable(baseClient, tempTableName);
      repos = createDynamoRepos(docClient, tempTableName);
      console.log(`Demo scenario storage: isolated temporary table ${tempTableName}`);
    }

    try {
      const result = await runDemoScenario(repos, {
        isShuttingDown: () => shuttingDown,
        logStep: (s) => console.log(JSON.stringify(s)),
      });

      const observedLevels = result.steps.map((s) => s.evaluatedLevel);
      const allSimulated = result.steps.every((s) => s.label === 'SIMULATED');
      const sentKeys = result.notifications
        .filter((n) => n.status === 'SENT')
        .map((n) => n.notificationKey);
      const expectedKeys = [
        'ESCALATION:ep_1:WATCH:1',
        'ESCALATION:ep_1:AT_RISK:2',
        'ESCALATION:ep_1:CRITICAL:3',
        'RECOVERY:ep_1:SAFE',
        'ESCALATION:ep_2:WATCH:1',
      ];
      const dupSkipped = result.steps.find(
        (s) => s.labelName === 'CRITICAL_IMMEDIATE_EP1'
      )?.skippedDuplicateCount;

      if (
        !allSimulated ||
        JSON.stringify(observedLevels) !== JSON.stringify(EXPECTED_DEMO_SCENARIO_LEVELS) ||
        JSON.stringify(result.persistedLevels) !== JSON.stringify(EXPECTED_DEMO_SCENARIO_LEVELS) ||
        !expectedKeys.every((k) => sentKeys.includes(k)) ||
        dupSkipped !== 1
      ) {
        throw new Error(
          `Demo progression verification failed: observed=${JSON.stringify(observedLevels)}, persisted=${JSON.stringify(result.persistedLevels)}, sentKeys=${JSON.stringify(sentKeys)}, dupSkipped=${dupSkipped}, allSimulated=${allSimulated}`
        );
      }

      console.log(
        JSON.stringify({
          status: 'DEMO_SCENARIO_VERIFIED',
          journeyId: result.journeyId,
          persistedHistoryCount: result.persistedHistoryCount,
          persistedLevels: result.persistedLevels,
          outboxSentKeys: sentKeys,
          dashboardCount: result.dashboardNotifications.length,
          ackLevel: result.ack?.ackedLevel,
        })
      );
    } finally {
      if (cleanupClient && tempTableName && !process.env.DEMO_TABLE_NAME) {
        await cleanupClient
          .send(new DeleteTableCommand({ TableName: tempTableName }))
          .catch(() => {});
      }
    }
    return;
  }

  // Non-scenario continuous local demo loop uses SimulatedProvider and explicit DEMO_TABLE_NAME / isolated temp table
  const targetTable = (process.env.DYNAMODB_TABLE_NAME ?? '').trim();
  if (!useMemoryStorage && (!targetTable || targetTable === 'FogMode')) {
    throw new Error(
      'Refusing continuous demo:monitor against persistent FogMode table; set DYNAMODB_TABLE_NAME to an isolated table or pass --storage memory.'
    );
  }

  const repos = useMemoryStorage
    ? createInMemoryRepos()
    : createDynamoRepos(
        createDynamoClients({ endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000' })
          .docClient,
        targetTable
      );

  const coordinator = new SnapshotCoordinator(repos.snapshots, new SimulatedProvider(), 300);
  console.log(
    `Fog Mode demo:monitor started (${useMemoryStorage ? 'in-memory' : `table=${targetTable}`}, interval=${intervalMs}ms)`
  );

  const loopTick = async () => {
    if (shuttingDown) return;
    const nowIso = new Date().toISOString();
    const summary = await runMonitorTick(
      { scheduledAt: nowIso },
      {
        repos,
        coordinator,
        workerId: `demo-monitor-${process.pid}`,
        nowIso: () => nowIso,
      }
    );
    console.log(JSON.stringify(summary));

    if (!runOnce && !shuttingDown) {
      setTimeout(() => {
        void loopTick();
      }, intervalMs);
    }
  };

  await loopTick();
}

main().catch((err) => {
  console.error('Demo monitor failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
