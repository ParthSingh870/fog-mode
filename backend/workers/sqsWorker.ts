import { SQSClient } from '@aws-sdk/client-sqs';
import { createMonitorTickHandler } from '../handlers/monitorTick';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import type { MonitorTickDeps } from '../services/monitorService';
import { ClaimedIntentSink } from '../services/notificationSink';
import {
  isProofModeExplicitlyRequested,
  resolveDefaultProofMetadataPath,
} from '../services/proofCampaign';
import { resolveSnapshotProvider } from '../services/providerFactory';
import { SnapshotCoordinator } from '../services/snapshotProviders';
import { HttpTelegramClient } from '../services/telegramClient';
import { loadTelegramConfig } from '../services/telegramConfig';
import { pollSqsOnce } from './sqsPoller';

async function main(): Promise<void> {
  const sqsEndpoint = (process.env.SQS_ENDPOINT ?? 'http://127.0.0.1:4566').trim();
  const queueName = (process.env.SQS_QUEUE_NAME ?? 'fog-monitor').trim();
  const queueUrl =
    (process.env.SQS_QUEUE_URL ?? '').trim() ||
    `${sqsEndpoint.replace(/\/$/, '')}/000000000000/${queueName}`;
  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim();

  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const repos = createDynamoRepos(docClient, tableName);

  const profile = (process.env.FOGMODE_PROFILE ?? 'aws-local').trim().toLowerCase();
  const provider = await resolveSnapshotProvider({
    budgetRepo: repos.budget,
    proofCampaignRepo: repos.proofCampaign,
    proofMetadataPath: resolveDefaultProofMetadataPath(),
    requireProofMetadataFile: isProofModeExplicitlyRequested(),
    profile,
    defaultMode: profile === 'aws-local' ? 'recorded' : 'simulated',
  });

  const tgConfig = loadTelegramConfig();
  const deps: MonitorTickDeps = {
    repos,
    coordinator: new SnapshotCoordinator(repos.snapshots, provider),
    notificationSink: new ClaimedIntentSink(repos.notifications),
    telegramClient: tgConfig.enabled ? new HttpTelegramClient(tgConfig) : undefined,
    workerId: process.env.WORKER_ID ?? `sqs-worker-${process.pid}`,
    evaluationMode: provider.label === 'RECORDED' ? 'retrospective' : 'live',
  };
  const tickHandler = createMonitorTickHandler(deps);

  const sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: sqsEndpoint,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  let shuttingDown = false;
  const onSignal = (sig: string) => {
    if (!shuttingDown) {
      shuttingDown = true;
      console.log(`Received ${sig}; finishing in-flight SQS poll before shutdown...`);
    }
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const runOnce = process.argv.includes('--once');
  const waitSeconds = Number(process.env.SQS_WAIT_SECONDS ?? (runOnce ? 2 : 10));
  console.log(
    `Fog Mode SQS worker started (queue: ${queueUrl}, table: ${tableName}, provider: ${provider.name})`
  );

  while (!shuttingDown) {
    const nowIso = new Date().toISOString();
    await repos.watchdog.recordWorkerHeartbeat(nowIso);

    const result = await pollSqsOnce({
      sqs,
      queueUrl,
      waitTimeSeconds: waitSeconds,
      visibilityTimeout: 30,
      handler: (event) => tickHandler(event),
    });

    if (result.receivedCount > 0) {
      console.log(
        JSON.stringify({
          received: result.receivedCount,
          processed: result.processedCount,
          failed: result.failedCount,
        })
      );
    }

    if (runOnce) break;
  }

  console.log('Fog Mode SQS worker stopped cleanly.');
}

main().catch((err) => {
  console.error('SQS worker failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
