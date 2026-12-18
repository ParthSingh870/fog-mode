import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { RoutingOutboxSink, TelegramOutboxSink } from '../services/notificationSink';
import { runOutboxOnce } from '../services/outboxService';
import { HttpTelegramClient } from '../services/telegramClient';
import { loadTelegramConfig, redactTelegramSecrets } from '../services/telegramConfig';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim();
  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const repos = createDynamoRepos(docClient, tableName);

  const tgConfig = loadTelegramConfig();
  const telegramSink = tgConfig.enabled
    ? new TelegramOutboxSink(repos.journeys, new HttpTelegramClient(tgConfig))
    : undefined;
  const sink = new RoutingOutboxSink(repos.notifications, telegramSink);

  let shuttingDown = false;
  const onSignal = (sig: string) => {
    if (!shuttingDown) {
      shuttingDown = true;
      console.log(`Received ${sig}; finishing in-flight outbox batch before shutdown...`);
    }
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const runOnce = process.argv.includes('--once');
  const pollIntervalMs = Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 5000);
  const channelsLabel = tgConfig.enabled ? 'DASHBOARD+TELEGRAM' : 'DASHBOARD';
  console.log(`Fog Mode outbox worker started (table: ${tableName}, channels: ${channelsLabel})`);

  while (!shuttingDown) {
    const summary = await runOutboxOnce({ repos, sink });
    if (
      summary.claimedCount > 0 ||
      summary.sentCount > 0 ||
      summary.suppressedCount > 0 ||
      summary.failedRetryableCount > 0 ||
      summary.permanentFailedCount > 0
    ) {
      console.log(JSON.stringify(summary));
    }

    if (runOnce || shuttingDown) break;
    await sleep(pollIntervalMs);
  }

  console.log('Fog Mode outbox worker stopped cleanly.');
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('Outbox worker failed:', redactTelegramSecrets(msg));
  process.exit(1);
});
