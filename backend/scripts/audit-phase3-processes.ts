import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createJourney } from '../services/journeyService';
import { SnapshotCoordinator } from '../services/snapshotProviders';

const ddbEndpoint = 'http://127.0.0.1:8000';
const lsEndpoint = 'http://127.0.0.1:4566';
const creds = { accessKeyId: 'test', secretAccessKey: 'test' };
const sqs = new SQSClient({ region: 'us-east-1', endpoint: lsEndpoint, credentials: creds });
const { baseClient, docClient } = createDynamoClients({ endpoint: ddbEndpoint });

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // ignore if already exited
  }
}

async function waitFor<T>(
  fn: () => Promise<T | null>,
  label: string,
  timeoutMs = 25000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== null) return val;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function verifyRealWorkerRestart(): Promise<Record<string, unknown>> {
  const suffix = Date.now();
  const tableName = `FogMode_audit_wrk_${suffix}`;
  const queueName = `fog-audit-wrk-${suffix}`;
  const queueUrl = `${lsEndpoint}/000000000000/${queueName}`;

  await ensureFogModeTable(baseClient, tableName);
  await sqs.send(new CreateQueueCommand({ QueueName: queueName }));

  let worker1Pid: number | undefined;
  let worker2Pid: number | undefined;
  let w1Logs = '';
  let w2Logs = '';

  try {
    const repos = createDynamoRepos(docClient, tableName);
    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-10',
        trainBNumber: '20801',
        trainBDate: '2026-12-10',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
        dataMode: 'RECORDED',
      },
      repos,
      { nowIso: '2026-12-10T17:20:00+05:30' }
    );

    const workerEnv = {
      ...process.env,
      DYNAMODB_ENDPOINT: ddbEndpoint,
      DYNAMODB_TABLE_NAME: tableName,
      SQS_ENDPOINT: lsEndpoint,
      SQS_QUEUE_URL: queueUrl,
      FOGMODE_PROVIDER: 'recorded',
      SQS_WAIT_SECONDS: '1',
    };

    const worker1 = spawn(process.execPath, ['--import', 'tsx', 'backend/workers/sqsWorker.ts'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...workerEnv, WORKER_ID: 'real-worker-1' },
    });
    worker1Pid = worker1.pid;
    worker1.stdout.on('data', (d) => { w1Logs += d.toString(); });
    worker1.stderr.on('data', (d) => { w1Logs += d.toString(); });

    await waitFor(async () => {
      const wd = await repos.watchdog.getState();
      return wd.lastWorkerHeartbeatAt ? wd : null;
    }, 'worker1 heartbeat');

    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          type: 'MONITOR_TICK',
          tickId: 'exec-uuid-worker1',
          scheduledAt: '2026-12-10T17:27:48+05:30',
        }),
      })
    );

    const afterWorker1 = await waitFor(async () => {
      const j = await repos.journeys.getById(created.journeyId);
      return j?.lastRisk ? j : null;
    }, 'worker1 evaluation');

    const wdAfterW1 = await repos.watchdog.getState();

    // Stop ONLY Worker 1 cleanly (wait briefly so its 1s SQS poll socket closes cleanly without dangling in LocalStack)
    killTree(worker1Pid);
    worker1Pid = undefined;
    await new Promise((r) => setTimeout(r, 1500));

    // Start real Worker 2
    const worker2 = spawn(process.execPath, ['--import', 'tsx', 'backend/workers/sqsWorker.ts'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...workerEnv, WORKER_ID: 'real-worker-2' },
    });
    worker2Pid = worker2.pid;
    worker2.stdout.on('data', (d) => { w2Logs += d.toString(); });
    worker2.stderr.on('data', (d) => { w2Logs += d.toString(); });

    await waitFor(async () => {
      const wd = await repos.watchdog.getState();
      return wd.lastWorkerHeartbeatAt &&
        wd.lastWorkerHeartbeatAt !== wdAfterW1.lastWorkerHeartbeatAt
        ? wd
        : null;
    }, 'worker2 heartbeat');

    const persistedBeforeRedelivery = await repos.journeys.getById(created.journeyId);

    // Send equivalent logical tick with DIFFERENT execution UUID & DIFFERENT SQS MessageId
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          type: 'MONITOR_TICK',
          tickId: 'exec-uuid-worker2-duplicate',
          scheduledAt: '2026-12-10T17:27:48+05:30',
        }),
      })
    );

    let lastDebug = {};
    await waitFor(async () => {
      const attrs = await sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: queueUrl,
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        })
      );
      const visible = Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 1);
      const inflight = Number(attrs.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 1);
      const wd = await repos.watchdog.getState();
      lastDebug = { visible, inflight, tick1: wdAfterW1.lastTickReceivedAt, tick2: wd.lastTickReceivedAt };
      return visible === 0 &&
        inflight === 0 &&
        wd.lastTickReceivedAt !== wdAfterW1.lastTickReceivedAt
        ? true
        : null;
    }, 'worker2 duplicate tick consumption').catch((e) => {
      throw new Error(`${e.message} debug=${JSON.stringify(lastDebug)}`);
    });

    const historyAfterWorker2 = await repos.risks.listByJourney(
      created.journeyId,
      20,
      Math.floor(Date.parse('2026-12-10T17:30:00+05:30') / 1000)
    );
    const notifsAfterWorker2 = await repos.notifications.listByJourney(created.journeyId);

    const summary = {
      journeyId: created.journeyId,
      worker1RiskLevel: afterWorker1.lastRisk?.level,
      worker1DataLabel: afterWorker1.lastRisk?.dataLabel,
      worker1TickId: afterWorker1.lastProcessedTickId,
      persistedBeforeWorker2: Boolean(persistedBeforeRedelivery?.lastRisk),
      riskHistoryCountAfterRedelivery: historyAfterWorker2.length,
      riskHistoryNotifiedFlag: historyAfterWorker2[0]?.notified,
      riskHistoryIntentStatus: historyAfterWorker2[0]?.notificationIntentStatus,
      notificationIntentsAfterRedelivery: notifsAfterWorker2.length,
    };

    if (
      summary.worker1RiskLevel !== 'WATCH' ||
      summary.worker1DataLabel !== 'RECORDED' ||
      !summary.persistedBeforeWorker2 ||
      summary.riskHistoryCountAfterRedelivery !== 1 ||
      summary.riskHistoryNotifiedFlag !== false ||
      summary.notificationIntentsAfterRedelivery !== 1
    ) {
      throw new Error(`Worker restart assertion failed: ${JSON.stringify(summary)}`);
    }

    return summary;
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\nW1=${w1Logs}\nW2=${w2Logs}`
    );
  } finally {
    killTree(worker1Pid);
    killTree(worker2Pid);
    await Promise.allSettled([
      sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl })),
      baseClient.send(new DeleteTableCommand({ TableName: tableName })),
    ]);
  }
}

async function runCacheHelper(
  tableName: string,
  counterFile: string,
  procName: string
): Promise<void> {
  const repos = createDynamoRepos(docClient, tableName);
  const countingProvider = {
    label: 'SIMULATED' as const,
    name: 'counting-fake',
    async getSnapshot(train: string, date: string, nowIso: string) {
      appendFileSync(counterFile, `${procName}\n`, 'utf8');
      await new Promise((r) => setTimeout(r, 150));
      return {
        trainNumber: train,
        startDate: date,
        calls: [],
        sourceUpdatedAt: nowIso,
        fetchedAt: nowIso,
        label: 'SIMULATED' as const,
        source: 'simulated' as const,
      };
    },
  };
  const coord = new SnapshotCoordinator(repos.snapshots, countingProvider, 300);
  const res = await coord.getOrFetch({
    trainNumber: '99501',
    startDate: '2026-12-17',
    nowIso: '2026-12-17T17:00:00+05:30',
  });
  console.log(JSON.stringify({ proc: procName, origin: res.origin }));
}

async function verifyCrossProcessSnapshotCache(): Promise<Record<string, unknown>> {
  const suffix = Date.now();
  const tableName = `FogMode_audit_cache_${suffix}`;
  const counterFile = path.join(os.tmpdir(), `fog-cache-count-${suffix}.log`);

  await ensureFogModeTable(baseClient, tableName);
  writeFileSync(counterFile, '', 'utf8');

  try {
    const runChild = (procName: string) =>
      new Promise<string>((resolve, reject) => {
        const p = spawn(
          process.execPath,
          ['--import', 'tsx', 'backend/scripts/audit-phase3-processes.ts', '--cache-helper', tableName, counterFile, procName],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let out = '';
        let err = '';
        p.stdout.on('data', (d) => { out += d.toString(); });
        p.stderr.on('data', (d) => { err += d.toString(); });
        p.on('exit', (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(err || `Child ${procName} exited ${code}`));
        });
      });

    const [outA, outB] = await Promise.all([runChild('procA'), runChild('procB')]);
    const outC = await runChild('procC');

    const calls = readFileSync(counterFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);

    return {
      concurrentResults: [JSON.parse(outA), JSON.parse(outB)],
      sequentialThirdProcess: JSON.parse(outC),
      totalCountingProviderCallsAcross3Processes: calls.length,
      callersThatInvokedProvider: calls,
    };
  } finally {
    if (existsSync(counterFile)) unlinkSync(counterFile);
    await baseClient.send(new DeleteTableCommand({ TableName: tableName })).catch(() => {});
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === '--cache-helper') {
    await runCacheHelper(process.argv[3]!, process.argv[4]!, process.argv[5]!);
    return;
  }

  const workerRestart = await verifyRealWorkerRestart();
  const crossProcessCache = await verifyCrossProcessSnapshotCache();
  console.log(JSON.stringify({ workerRestart, crossProcessCache }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
