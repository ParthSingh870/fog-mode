import { z } from 'zod';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { runMonitorTick, type MonitorTickDeps } from '../services/monitorService';
import { ClaimedIntentSink } from '../services/notificationSink';
import {
  isProofModeExplicitlyRequested,
  resolveDefaultProofMetadataPath,
} from '../services/proofCampaign';
import { resolveSnapshotProvider } from '../services/providerFactory';
import { SnapshotCoordinator } from '../services/snapshotProviders';
import { HttpTelegramClient } from '../services/telegramClient';
import { loadTelegramConfig } from '../services/telegramConfig';

export interface SqsRecordLike {
  messageId: string;
  receiptHandle: string;
  body: string;
  attributes?: Record<string, string>;
}

export interface SqsEventLike {
  Records: SqsRecordLike[];
}

export interface SqsBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
  processedIds: string[];
}

export const MonitorTickPayloadSchema = z.object({
  type: z.literal('MONITOR_TICK'),
  tickId: z.string().min(1).optional(),
  scheduledAt: z.string().min(1).optional(),
  triggeredAt: z.string().min(1).optional(),
  source: z.string().optional(),
});

export type MonitorTickPayload = z.infer<typeof MonitorTickPayloadSchema>;

export type MonitorTickCallback = (
  payload: MonitorTickPayload,
  messageId: string
) => Promise<void> | void;

let cachedDefaultDepsPromise: Promise<MonitorTickDeps> | undefined;

export function resetDefaultMonitorTickDepsForTests(): void {
  cachedDefaultDepsPromise = undefined;
}

async function buildDefaultRuntimeTickDeps(): Promise<MonitorTickDeps> {
  const profile = (process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const storagePref = (process.env.FOGMODE_STORAGE ?? 'dynamodb').trim().toLowerCase();
  const repos =
    storagePref === 'memory' && profile !== 'prod'
      ? createInMemoryRepos()
      : (() => {
          const { docClient } = createDynamoClients();
          const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
          return createDynamoRepos(docClient, tableName);
        })();

  const useLocalMetadata = storagePref !== 'memory' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  const provider = await resolveSnapshotProvider({
    budgetRepo: repos.budget,
    proofCampaignRepo: repos.proofCampaign,
    proofMetadataPath: useLocalMetadata ? resolveDefaultProofMetadataPath() : null,
    requireProofMetadataFile: useLocalMetadata && isProofModeExplicitlyRequested(),
    profile,
    defaultMode: profile === 'prod' ? 'live' : 'recorded',
  });

  const tgConfig = loadTelegramConfig();
  return {
    repos,
    coordinator: new SnapshotCoordinator(repos.snapshots, provider),
    notificationSink: new ClaimedIntentSink(repos.notifications),
    telegramClient: tgConfig.enabled ? new HttpTelegramClient(tgConfig) : undefined,
    evaluationMode: provider.label === 'RECORDED' ? 'retrospective' : 'live',
  };
}

function getDefaultRuntimeTickDeps(): Promise<MonitorTickDeps> {
  if (!cachedDefaultDepsPromise) {
    cachedDefaultDepsPromise = buildDefaultRuntimeTickDeps().catch((err) => {
      cachedDefaultDepsPromise = undefined;
      throw err;
    });
  }
  return cachedDefaultDepsPromise;
}

/**
 * Dependency-injected SQS batch handler factory for local workers and tests.
 * Resolves runtime dependencies once per batch rather than per individual record.
 */
export function createMonitorTickHandler(
  callbackOrDeps?: MonitorTickCallback | MonitorTickDeps
): (event: SqsEventLike) => Promise<SqsBatchResponse> {
  return async (event: SqsEventLike): Promise<SqsBatchResponse> => {
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];
    const processedIds: string[] = [];
    const records = event.Records ?? [];
    if (records.length === 0) {
      return { batchItemFailures, processedIds };
    }

    let resolvedDeps: MonitorTickDeps | undefined;
    if (typeof callbackOrDeps !== 'function') {
      resolvedDeps = callbackOrDeps ?? (await getDefaultRuntimeTickDeps());
    }

    for (const record of records) {
      try {
        const parsed = MonitorTickPayloadSchema.parse(JSON.parse(record.body));

        const tickInput = {
          ...parsed,
          sqsSentTimestampMs: record.attributes?.SentTimestamp,
        };

        if (typeof callbackOrDeps === 'function') {
          await callbackOrDeps(parsed, record.messageId);
        } else {
          const summary = await runMonitorTick(tickInput, resolvedDeps!);
          if (summary.failedCount > 0) {
            throw new Error(
              `Tick ${summary.tickId} had ${summary.failedCount} failed journey(s)`
            );
          }
        }

        processedIds.push(record.messageId);
      } catch {
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures, processedIds };
  };
}

/**
 * Official AWS Lambda SQS entrypoint: strictly accepts `(event, context)`.
 * Never interprets the Lambda runtime `context` object as repository dependencies.
 */
export async function monitorTickHandler(
  event: SqsEventLike,
  _context?: unknown
): Promise<SqsBatchResponse> {
  const handler = createMonitorTickHandler();
  return handler(event);
}
