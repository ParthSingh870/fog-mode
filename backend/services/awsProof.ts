import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  ListTablesCommand,
  UpdateTimeToLiveCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  GetScheduleCommand,
  ListSchedulesCommand,
  SchedulerClient,
} from '@aws-sdk/client-scheduler';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomBytes } from 'node:crypto';
import type { RiskLevel, TrainSnapshot } from '../../shared/types';
import { createApiHandler, type ApiGatewayEventLike, type ApiGatewayResult } from '../handlers/api';
import { createMonitorTickHandler } from '../handlers/monitorTick';
import { createDynamoClients, resolveSafeLocalDynamoEndpoint } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { toUtcIso } from '../repositories/timeUtils';
import { createJourney } from './journeyService';
import { resolveLogicalTick } from './monitorService';
import { toIstIso } from './normaliser';
import { ClaimedIntentSink, DashboardSink } from './notificationSink';
import { runOutboxOnce } from './outboxService';
import { ScenarioProvider, SnapshotCoordinator } from './snapshotProviders';
import { pollSqsOnce, type PollOnceOptions, type PollOnceResult } from '../workers/sqsPoller';

const ALLOWED_LOCALSTACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  'localstack',
  'localstack-practice',
  'host.docker.internal',
]);

const RESERVED_APP_TABLES = new Set(['FogMode']);
const RESERVED_APP_QUEUES = new Set(['fog-monitor', 'fog-monitor-dlq']);
const RESERVED_APP_SCHEDULES = new Set(['fog-monitor-1m']);

export const DEFAULT_PROOF_SCHEDULER_TIMEOUT_MS = 85_000;
export const DEFAULT_PROOF_REGION = 'us-east-1';

export type ProofStageStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface ProofStageResult {
  key:
    | 'dynamodb_reachable'
    | 'localstack_reachable'
    | 'isolated_resources_created'
    | 'scheduler_delivered_tick'
    | 'worker_processed_tick'
    | 'risk_engine_evaluated'
    | 'dynamodb_state_persisted'
    | 'outbox_created'
    | 'dashboard_delivered'
    | 'protected_api_verified'
    | 'duplicate_tick_verified'
    | 'cleanup_completed';
  label: string;
  status: ProofStageStatus;
  detail: string;
}

export interface AwsProofResourceNames {
  runId: string;
  tableName: string;
  mainQueueName: string;
  dlqName: string;
  scheduleName: string;
  mainQueueUrl?: string;
  dlqUrl?: string;
}

export interface AwsProofEvidence {
  trainPair: string;
  interchange: string;
  destination: string;
  dataLabel: 'SIMULATED';
  riskLevel?: RiskLevel;
  transferRequiredMinutes?: number;
  observedSimulatedGapMinutes?: number;
  riskMarginMinutes?: number;
  historyCount?: number;
  outboxCount?: number;
  dashboardNotificationCount?: number;
  notificationLevel?: RiskLevel;
  protectedApiUnauthStatus?: number;
  protectedApiInvalidStatus?: number;
  protectedApiAuthorizedStatus?: number;
  schedulerMessageId?: string;
  logicalTickId?: string;
  duplicateReplayMessageMatched?: boolean;
  duplicateReplayDueCount?: number;
  duplicateReplayLogicalTickId?: string;
  duplicateReplayPriorTickMarkerVerified?: boolean;
  duplicateReplayLeaseClaimsAttempted?: number;
  duplicateReplayCommitsAttempted?: number;
  duplicateReplayHistoryDelta?: number;
  duplicateReplayNotificationDelta?: number;
  duplicateReplayDashboardDelta?: number;
  duplicateReplayEvidenceKind?: 'OBSERVED_IDEMPOTENT_BEHAVIOR';
  duplicateReplayNote?: string;
  elapsedMs: number;
  schedulerDeliveryMs?: number;
}

export type AwsProofCleanupStatus =
  | 'NOTHING_CREATED'
  | 'DELETED_AND_VERIFIED'
  | 'CLEANUP_FAILED'
  | 'UNVERIFIED_OWNERSHIP';

export interface AwsProofCleanupResult {
  status: AwsProofCleanupStatus;
  succeeded: boolean;
  attempted: string[];
  deleted: string[];
  verifiedAbsent: string[];
  unverified: string[];
  failed: Array<{ resource: string; reason: string }>;
  manualRecoveryCommands: string[];
}

export interface AwsProofReport {
  runId: string;
  overallResult: 'PASS' | 'FAIL';
  environment: 'LOCAL_AWS_EMULATION';
  dataLabel: 'SIMULATED';
  executionNote: string;
  endpoints: {
    dynamodb: string;
    localstack: string;
    region: string;
  };
  resources: AwsProofResourceNames;
  stages: ProofStageResult[];
  evidence: AwsProofEvidence;
  cleanup: AwsProofCleanupResult;
  errors: string[];
  limitations: string[];
}

export interface AwsProofOptions {
  ddbEndpoint?: string;
  localstackEndpoint?: string;
  region?: string;
  schedulerTimeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface ProofSqsClient {
  send(command: unknown): Promise<unknown>;
}

export interface ProofSchedulerClient {
  send(command: unknown): Promise<unknown>;
}

export interface ProofDynamoClients {
  baseClient: { send(command: unknown): Promise<unknown> };
  docClient: DynamoDBDocumentClient;
}

export interface AwsProofDeps {
  now?: () => Date;
  randomHex?: (bytes: number) => string;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  createDdbClients?: (params: { endpoint: string; region: string }) => ProofDynamoClients;
  createSqsClient?: (params: {
    endpoint: string;
    region: string;
    credentials: { accessKeyId: string; secretAccessKey: string };
  }) => ProofSqsClient;
  createSchedulerClient?: (params: {
    endpoint: string;
    region: string;
    credentials: { accessKeyId: string; secretAccessKey: string };
  }) => ProofSchedulerClient;
  /** Optional proof-only opaque bootstrap override; if it throws, table ownership is treated as unverified. */
  ensureTableFn?: (
    client: DynamoDBClient,
    tableName: string
  ) => Promise<{ tableName: string; created: boolean; ttlEnabled: boolean; gsiVerified: boolean }>;
  createReposFn?: (docClient: DynamoDBDocumentClient, tableName: string) => RepoBundle;
  pollSqsOnceFn?: (options: PollOnceOptions) => Promise<PollOnceResult>;
  apiHandlerFactory?: typeof createApiHandler;
}

const SENSITIVE_ERROR_PATTERNS: RegExp[] = [
  /bot\d{5,12}:[A-Za-z0-9_-]{8,}/gi,
  /Bearer\s+[A-Za-z0-9._-]{6,}/gi,
  /x-journey-token["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi,
  /SecretAccessKey["']?\s*[:=]\s*["']?[^\s"']+/gi,
  /\brr_[A-Za-z0-9_-]{8,}\b/gi,
  /AKIA[0-9A-Z]{12,}/g,
  /C:[\\/][^\s"']+/gi,
  /\/(?:Users|home)\/[^\s"']+/gi,
];

export function redactProofMessage(raw: unknown, extraSecrets: string[] = []): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? 'Unknown error');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  for (const pat of SENSITIVE_ERROR_PATTERNS) {
    msg = msg.replace(pat, '[REDACTED]');
  }
  return msg;
}

function isNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: string }).name ?? '';
  const message = (err as { message?: string }).message ?? '';
  return (
    name === 'ResourceNotFoundException' ||
    name === 'QueueDoesNotExist' ||
    name === 'AWS.SimpleQueueService.NonExistentQueue' ||
    /does not exist|not found/i.test(message)
  );
}

export function validateSafeLocalStackEndpoint(explicitEndpoint?: string): string {
  const endpoint = (explicitEndpoint ?? 'http://127.0.0.1:4566').trim();
  if (!endpoint) {
    throw new Error('LocalStack endpoint cannot be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid LocalStack endpoint URL: "${endpoint}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported LocalStack endpoint protocol: "${parsed.protocol}"`);
  }
  if (!ALLOWED_LOCALSTACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local LocalStack host "${parsed.hostname}". AWS proof only runs against local emulators.`
    );
  }
  return parsed.toString().replace(/\/$/, '');
}

export function buildTrustedLocalQueueUrl(expectedOrigin: string, queueName: string): string {
  const origin = new URL(expectedOrigin).origin;
  return `${origin}/000000000000/${queueName}`;
}

export function validateSafeLocalQueueUrl(
  rawUrl: string | undefined,
  expectedOrigin: string,
  expectedQueueName: string
): string {
  const candidate = (rawUrl ?? '').trim();
  if (!candidate) {
    throw new Error(`Empty SQS queue URL returned for isolated queue "${expectedQueueName}".`);
  }
  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(candidate);
    expected = new URL(expectedOrigin);
  } catch {
    throw new Error(`Invalid SQS queue URL returned for ${expectedQueueName}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsafe SQS queue URL protocol: "${parsed.protocol}"`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCALSTACK_HOSTS.has(host) && !host.endsWith('.localhost.localstack.cloud')) {
    throw new Error(`Refusing unsafe external SQS queue host "${parsed.hostname}".`);
  }
  const pathSegments = parsed.pathname.split('/').filter(Boolean);
  const actualQueueName = pathSegments[pathSegments.length - 1];
  if (actualQueueName !== expectedQueueName) {
    throw new Error(
      `SQS queue URL path "${parsed.pathname}" does not match expected isolated queue "${expectedQueueName}".`
    );
  }
  return `${expected.origin}/000000000000/${expectedQueueName}`;
}

export function buildIsolatedResourceNames(nowDate: Date, randomHexStr: string): AwsProofResourceNames {
  const cleanHex = randomHexStr.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || 'proof01';
  const epochTag = Math.floor(nowDate.getTime() / 1000).toString(36);
  const runId = `${epochTag}_${cleanHex}`;
  const queueTag = `${epochTag}-${cleanHex}`;
  const names: AwsProofResourceNames = {
    runId,
    tableName: `FogMode_proof_${runId}`,
    mainQueueName: `fog-monitor-proof-${queueTag}`,
    dlqName: `fog-monitor-proof-dlq-${queueTag}`,
    scheduleName: `fog-monitor-proof-schedule-${queueTag}`,
  };

  if (
    RESERVED_APP_TABLES.has(names.tableName) ||
    RESERVED_APP_QUEUES.has(names.mainQueueName) ||
    RESERVED_APP_QUEUES.has(names.dlqName) ||
    RESERVED_APP_SCHEDULES.has(names.scheduleName)
  ) {
    throw new Error('Generated proof resource name collides with reserved application resources.');
  }
  return names;
}

function makeDeterministicCriticalSnapshots(anchorMs: number): Record<string, TrainSnapshot> {
  const sourceUpdatedAt = toIstIso(new Date(anchorMs).toISOString());
  const trainADate = sourceUpdatedAt.slice(0, 10);
  const trainBDate = trainADate;
  const schedArrA = toIstIso(new Date(anchorMs + 15 * 60_000).toISOString());
  const predArrA = toIstIso(new Date(anchorMs + 45 * 60_000).toISOString()); // +30m delayed
  const schedDepB = toIstIso(new Date(anchorMs + 65 * 60_000).toISOString());
  const predDepB = schedDepB; // 20m raw gap vs 25m required transfer (luggage) -> CRITICAL (-5m margin)

  return {
    [`12367#${trainADate}`]: {
      trainNumber: '12367',
      startDate: trainADate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: schedArrA,
          arrival: { at: predArrA, provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt,
      fetchedAt: sourceUpdatedAt,
      label: 'SIMULATED',
      source: 'simulated',
    },
    [`20801#${trainBDate}`]: {
      trainNumber: '20801',
      startDate: trainBDate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: schedDepB,
          departure: { at: predDepB, provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt,
      fetchedAt: sourceUpdatedAt,
      label: 'SIMULATED',
      source: 'simulated',
    },
  };
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new Error('AWS proof aborted by caller');
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('AWS proof aborted by caller'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function validateProofTableDescription(
  tableName: string,
  desc: {
    Table?: {
      TableStatus?: string;
      KeySchema?: Array<{ AttributeName?: string; KeyType?: string }>;
      AttributeDefinitions?: Array<{ AttributeName?: string; AttributeType?: string }>;
      GlobalSecondaryIndexes?: Array<{
        IndexName?: string;
        KeySchema?: Array<{ AttributeName?: string; KeyType?: string }>;
      }>;
    };
  }
): void {
  const tbl = desc.Table;
  if (!tbl || tbl.TableStatus !== 'ACTIVE') {
    throw new Error(`Created table "${tableName}" did not reach ACTIVE status`);
  }
  const hasPk = tbl.KeySchema?.some((k) => k.AttributeName === 'PK' && k.KeyType === 'HASH');
  const hasSk = tbl.KeySchema?.some((k) => k.AttributeName === 'SK' && k.KeyType === 'RANGE');
  if (!hasPk || !hasSk || (tbl.KeySchema?.length ?? 0) !== 2) {
    throw new Error(`Table "${tableName}" failed primary KeySchema validation (expected PK/SK)`);
  }
  const gsi1 = tbl.GlobalSecondaryIndexes?.find((g) => g.IndexName === 'GSI1');
  const hasGsiPk = gsi1?.KeySchema?.some((k) => k.AttributeName === 'gsi1pk' && k.KeyType === 'HASH');
  const hasGsiSk = gsi1?.KeySchema?.some((k) => k.AttributeName === 'gsi1sk' && k.KeyType === 'RANGE');
  if (!gsi1 || !hasGsiPk || !hasGsiSk) {
    throw new Error(`Table "${tableName}" failed GSI1 validation (expected gsi1pk/gsi1sk)`);
  }
}

export async function runAwsProof(
  options: AwsProofOptions = {},
  deps: AwsProofDeps = {}
): Promise<AwsProofReport> {
  const nowFn = deps.now ?? (() => new Date());
  const startedAtMs = nowFn().getTime();
  const sleepFn = deps.sleep ?? defaultSleep;
  const randomHexFn = deps.randomHex ?? ((bytes) => randomBytes(bytes).toString('hex'));

  const region = (options.region ?? DEFAULT_PROOF_REGION).trim() || DEFAULT_PROOF_REGION;
  const rawDdbEndpoint = (
    options.ddbEndpoint ??
    process.env.DYNAMODB_ENDPOINT ??
    'http://127.0.0.1:8000'
  ).trim();
  const rawLsEndpoint = (
    options.localstackEndpoint ??
    process.env.SQS_ENDPOINT ??
    process.env.AWS_ENDPOINT_URL ??
    'http://127.0.0.1:4566'
  ).trim();

  let createdJourneyToken = '';
  const safeRedact = (raw: unknown) => redactProofMessage(raw, [createdJourneyToken]);
  const schedulerTimeoutMs = Math.max(50, options.schedulerTimeoutMs ?? DEFAULT_PROOF_SCHEDULER_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 2000);

  const resources = buildIsolatedResourceNames(new Date(startedAtMs), randomHexFn(3));
  const stages: ProofStageResult[] = [];
  const errors: string[] = [];
  const evidence: AwsProofEvidence = {
    trainPair: '12367 -> 20801',
    interchange: 'PNBE',
    destination: 'NDLS',
    dataLabel: 'SIMULATED',
    elapsedMs: 0,
  };
  const cleanup: AwsProofCleanupResult = {
    status: 'NOTHING_CREATED',
    succeeded: true,
    attempted: [],
    deleted: [],
    verifiedAbsent: [],
    unverified: [],
    failed: [],
    manualRecoveryCommands: [],
  };

  let safeDdbEndpoint = rawDdbEndpoint;
  let safeLsEndpoint = rawLsEndpoint;
  let ddbClients: ProofDynamoClients | undefined;
  let sqsClient: ProofSqsClient | undefined;
  let schedulerClient: ProofSchedulerClient | undefined;

  const ownedResources = {
    tableCreatedByRun: false,
    dlqCreatedByRun: false,
    dlqTrustedUrl: undefined as string | undefined,
    mainQueueCreatedByRun: false,
    mainQueueTrustedUrl: undefined as string | undefined,
    scheduleCreatedByRun: false,
  };
  const uncertainOwnership = new Map<string, string>(); // resourceId -> manual recovery hint

  const markUncertain = (resourceId: string, recoveryCmd: string) => {
    uncertainOwnership.set(resourceId, recoveryCmd);
  };
  const pushUnique = (arr: string[], value: string) => {
    if (!arr.includes(value)) arr.push(value);
  };

  try {
    // Stage A1: Endpoint validation & DynamoDB Local preflight (strictly no cloud / no .env)
    let ready = true;
    try {
      safeDdbEndpoint = resolveSafeLocalDynamoEndpoint(rawDdbEndpoint);
      safeLsEndpoint = validateSafeLocalStackEndpoint(rawLsEndpoint);
      ddbClients = (
        deps.createDdbClients ??
        (({ endpoint, region: reg }) =>
          createDynamoClients({ endpoint, region: reg, profile: 'demo', allowAwsCloud: false }))
      )({ endpoint: safeDdbEndpoint, region });
      await ddbClients.baseClient.send(new ListTablesCommand({ Limit: 1 }));
      stages.push({
        key: 'dynamodb_reachable',
        label: 'DynamoDB Local reachable',
        status: 'PASS',
        detail: `Verified local endpoint ${safeDdbEndpoint}`,
      });
    } catch (err) {
      ready = false;
      const msg = safeRedact(err);
      stages.push({
        key: 'dynamodb_reachable',
        label: 'DynamoDB Local reachable',
        status: 'FAIL',
        detail: `${msg}. Start DynamoDB Local (port 8000) before running aws:proof.`,
      });
      errors.push(`DynamoDB Local preflight failed: ${msg}`);
    }

    // Stage A2: LocalStack SQS + Scheduler preflight
    const dummyCredentials = { accessKeyId: 'proof', secretAccessKey: 'proof' };
    if (ready) {
      try {
        sqsClient = (
          deps.createSqsClient ??
          (({ endpoint, region: reg, credentials }) =>
            new SQSClient({ endpoint, region: reg, credentials }))
        )({ endpoint: safeLsEndpoint, region, credentials: dummyCredentials });
        schedulerClient = (
          deps.createSchedulerClient ??
          (({ endpoint, region: reg, credentials }) =>
            new SchedulerClient({ endpoint, region: reg, credentials }))
        )({ endpoint: safeLsEndpoint, region, credentials: dummyCredentials });

        await sqsClient.send(new ListQueuesCommand({ MaxResults: 1 }));
        await schedulerClient.send(new ListSchedulesCommand({ MaxResults: 1 }));
        stages.push({
          key: 'localstack_reachable',
          label: 'LocalStack SQS and Scheduler reachable',
          status: 'PASS',
          detail: `Verified SQS & Scheduler at ${safeLsEndpoint}`,
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        stages.push({
          key: 'localstack_reachable',
          label: 'LocalStack SQS and Scheduler reachable',
          status: 'FAIL',
          detail: `${msg}. Start LocalStack (port 4566 with sqs,scheduler) before running aws:proof.`,
        });
        errors.push(`LocalStack preflight failed: ${msg}`);
      }
    }

    // Stage B: Collision refusal + step-wise ownership-tracked isolated creation
    if (ready && ddbClients && sqsClient && schedulerClient) {
      try {
        // B1. Refuse pre-existing collisions BEFORE any mutation
        let existingTable = false;
        try {
          await ddbClients.baseClient.send(new DescribeTableCommand({ TableName: resources.tableName }));
          existingTable = true;
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
        if (existingTable) {
          throw new Error(`Refusing to reuse pre-existing table "${resources.tableName}"`);
        }

        for (const qName of [resources.dlqName, resources.mainQueueName]) {
          let existingQueue = false;
          try {
            await sqsClient.send(new GetQueueUrlCommand({ QueueName: qName }));
            existingQueue = true;
          } catch (err) {
            if (!isNotFoundError(err)) throw err;
          }
          if (existingQueue) {
            throw new Error(`Refusing to reuse pre-existing queue "${qName}"`);
          }
        }

        let existingSchedule = false;
        try {
          await schedulerClient.send(new GetScheduleCommand({ Name: resources.scheduleName }));
          existingSchedule = true;
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
        if (existingSchedule) {
          throw new Error(`Refusing to reuse pre-existing schedule "${resources.scheduleName}"`);
        }

        // B2. Isolated DynamoDB table creation & verification (separate ownership establishment from schema/TTL checks)
        if (deps.ensureTableFn) {
          try {
            const tblBoot = await deps.ensureTableFn(
              ddbClients.baseClient as DynamoDBClient,
              resources.tableName
            );
            if (!tblBoot.created) {
              throw new Error(`Isolated table "${resources.tableName}" was not freshly created`);
            }
            ownedResources.tableCreatedByRun = true;
            if (!tblBoot.gsiVerified || !tblBoot.ttlEnabled) {
              throw new Error(
                `Isolated table verification failed (gsi=${tblBoot.gsiVerified}, ttl=${tblBoot.ttlEnabled})`
              );
            }
          } catch (err) {
            if (!ownedResources.tableCreatedByRun) {
              // Opaque helper failed before returning `created`; ownership cannot be safely presumed.
              markUncertain(
                `table:${resources.tableName}`,
                `aws --endpoint-url=${safeDdbEndpoint} dynamodb describe-table --table-name ${resources.tableName}`
              );
            }
            throw err;
          }
        } else {
          try {
            await ddbClients.baseClient.send(
              new CreateTableCommand({
                TableName: resources.tableName,
                BillingMode: 'PAY_PER_REQUEST',
                AttributeDefinitions: [
                  { AttributeName: 'PK', AttributeType: 'S' },
                  { AttributeName: 'SK', AttributeType: 'S' },
                  { AttributeName: 'gsi1pk', AttributeType: 'S' },
                  { AttributeName: 'gsi1sk', AttributeType: 'S' },
                ],
                KeySchema: [
                  { AttributeName: 'PK', KeyType: 'HASH' },
                  { AttributeName: 'SK', KeyType: 'RANGE' },
                ],
                GlobalSecondaryIndexes: [
                  {
                    IndexName: 'GSI1',
                    KeySchema: [
                      { AttributeName: 'gsi1pk', KeyType: 'HASH' },
                      { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
                    ],
                    Projection: { ProjectionType: 'ALL' },
                  },
                ],
              })
            );
            // Ownership is established immediately upon CreateTableCommand success, BEFORE wait/verify/TTL steps!
            ownedResources.tableCreatedByRun = true;
          } catch (err) {
            const errName = (err as { name?: string })?.name ?? '';
            if (errName !== 'ResourceInUseException') {
              // Ambiguous network/timeout failure during CreateTableCommand: do not blindly delete, flag uncertain!
              markUncertain(
                `table:${resources.tableName}`,
                `aws --endpoint-url=${safeDdbEndpoint} dynamodb describe-table --table-name ${resources.tableName}`
              );
            }
            throw err;
          }
        }

        // Verify ACTIVE + KeySchema + GSI1 + enable/verify TTL after ownership is already recorded
        let tblDesc: { Table?: { TableStatus?: string } } | undefined;
        for (let i = 0; i < 30; i++) {
          tblDesc = (await ddbClients.baseClient.send(
            new DescribeTableCommand({ TableName: resources.tableName })
          )) as { Table?: { TableStatus?: string } };
          if (tblDesc.Table?.TableStatus === 'ACTIVE') break;
          await sleepFn(200, options.signal);
        }
        validateProofTableDescription(
          resources.tableName,
          tblDesc as Parameters<typeof validateProofTableDescription>[1]
        );

        const initialTtl = (await ddbClients.baseClient.send(
          new DescribeTimeToLiveCommand({ TableName: resources.tableName })
        )) as { TimeToLiveDescription?: { TimeToLiveStatus?: string; AttributeName?: string } };
        if (
          (initialTtl.TimeToLiveDescription?.TimeToLiveStatus !== 'ENABLED' &&
            initialTtl.TimeToLiveDescription?.TimeToLiveStatus !== 'ENABLING') ||
          initialTtl.TimeToLiveDescription?.AttributeName !== 'ttl'
        ) {
          await ddbClients.baseClient.send(
            new UpdateTimeToLiveCommand({
              TableName: resources.tableName,
              TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' },
            })
          );
          const verifiedTtl = (await ddbClients.baseClient.send(
            new DescribeTimeToLiveCommand({ TableName: resources.tableName })
          )) as { TimeToLiveDescription?: { TimeToLiveStatus?: string; AttributeName?: string } };
          if (
            (verifiedTtl.TimeToLiveDescription?.TimeToLiveStatus !== 'ENABLED' &&
              verifiedTtl.TimeToLiveDescription?.TimeToLiveStatus !== 'ENABLING') ||
            verifiedTtl.TimeToLiveDescription?.AttributeName !== 'ttl'
          ) {
            throw new Error(`Table "${resources.tableName}" failed TTL verification`);
          }
        }

        // B3. Isolated DLQ creation: establish ownership + trusted delete URL immediately upon CreateQueueCommand success
        const trustedDlqUrl = buildTrustedLocalQueueUrl(safeLsEndpoint, resources.dlqName);
        let dlqCreateRes: { QueueUrl?: string };
        try {
          dlqCreateRes = (await sqsClient.send(
            new CreateQueueCommand({
              QueueName: resources.dlqName,
              Attributes: { MessageRetentionPeriod: '1209600' },
            })
          )) as { QueueUrl?: string };
        } catch (err) {
          markUncertain(
            `dlq:${resources.dlqName}`,
            `aws --endpoint-url=${safeLsEndpoint} sqs get-queue-url --queue-name ${resources.dlqName}`
          );
          throw err;
        }
        ownedResources.dlqCreatedByRun = true;
        ownedResources.dlqTrustedUrl = trustedDlqUrl;
        resources.dlqUrl = validateSafeLocalQueueUrl(
          dlqCreateRes.QueueUrl,
          safeLsEndpoint,
          resources.dlqName
        );

        const dlqAttrs = (await sqsClient.send(
          new GetQueueAttributesCommand({ QueueUrl: resources.dlqUrl, AttributeNames: ['QueueArn'] })
        )) as { Attributes?: Record<string, string> };
        const dlqArn =
          dlqAttrs.Attributes?.QueueArn ?? `arn:aws:sqs:${region}:000000000000:${resources.dlqName}`;

        // B4. Isolated Main Queue creation: establish ownership + trusted delete URL immediately upon CreateQueueCommand success
        const trustedMainUrl = buildTrustedLocalQueueUrl(safeLsEndpoint, resources.mainQueueName);
        let mainCreateRes: { QueueUrl?: string };
        try {
          mainCreateRes = (await sqsClient.send(
            new CreateQueueCommand({
              QueueName: resources.mainQueueName,
              Attributes: {
                VisibilityTimeout: '15',
                ReceiveMessageWaitTimeSeconds: '2',
                RedrivePolicy: JSON.stringify({
                  deadLetterTargetArn: dlqArn,
                  maxReceiveCount: 3,
                }),
              },
            })
          )) as { QueueUrl?: string };
        } catch (err) {
          markUncertain(
            `queue:${resources.mainQueueName}`,
            `aws --endpoint-url=${safeLsEndpoint} sqs get-queue-url --queue-name ${resources.mainQueueName}`
          );
          throw err;
        }
        ownedResources.mainQueueCreatedByRun = true;
        ownedResources.mainQueueTrustedUrl = trustedMainUrl;
        resources.mainQueueUrl = validateSafeLocalQueueUrl(
          mainCreateRes.QueueUrl,
          safeLsEndpoint,
          resources.mainQueueName
        );

        const mainAttrs = (await sqsClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: resources.mainQueueUrl,
            AttributeNames: ['QueueArn', 'RedrivePolicy'],
          })
        )) as { Attributes?: Record<string, string> };
        const redriveParsed = mainAttrs.Attributes?.RedrivePolicy
          ? (JSON.parse(mainAttrs.Attributes.RedrivePolicy) as {
              deadLetterTargetArn?: string;
              maxReceiveCount?: number;
            })
          : {};
        if (redriveParsed.deadLetterTargetArn !== dlqArn || Number(redriveParsed.maxReceiveCount) !== 3) {
          throw new Error('Isolated main queue failed RedrivePolicy verification');
        }

        stages.push({
          key: 'isolated_resources_created',
          label: 'Isolated resources created',
          status: 'PASS',
          detail: `Table ${resources.tableName}, Queue ${resources.mainQueueName}, DLQ ${resources.dlqName}`,
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        stages.push({
          key: 'isolated_resources_created',
          label: 'Isolated resources created',
          status: 'FAIL',
          detail: msg,
        });
        errors.push(`Isolated resource setup failed: ${msg}`);
      }
    }

    // Stage C: Deterministic SIMULATED journey + ScenarioProvider (0 private/live calls)
    let repos: RepoBundle | undefined;
    let scenario: ScenarioProvider | undefined;
    let createdJourney: Awaited<ReturnType<typeof createJourney>> | undefined;
    if (ready && ddbClients) {
      try {
        repos = (deps.createReposFn ?? createDynamoRepos)(ddbClients.docClient, resources.tableName);
        const anchorMs = nowFn().getTime();
        const anchorIst = toIstIso(new Date(anchorMs).toISOString());
        const startDate = anchorIst.slice(0, 10);
        scenario = new ScenarioProvider([
          {
            simulatedNowIso: anchorIst,
            snapshots: makeDeterministicCriticalSnapshots(anchorMs),
          },
        ]);
        if (scenario.label !== 'SIMULATED') {
          throw new Error(`Expected SIMULATED provider, got ${scenario.label}`);
        }
        createdJourney = await createJourney(
          {
            trainANumber: '12367',
            trainADate: startDate,
            trainBNumber: '20801',
            trainBDate: startDate,
            interchangeStation: 'PNBE',
            destinationStation: 'NDLS',
            profilePreset: 'luggage',
            language: 'en',
            dataMode: 'SIMULATED',
          },
          repos,
          { nowIso: anchorIst }
        );
        createdJourneyToken = createdJourney.token;
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        stages.push({
          key: 'risk_engine_evaluated',
          label: 'Deterministic journey creation',
          status: 'FAIL',
          detail: msg,
        });
        errors.push(`Journey creation failed: ${msg}`);
      }
    }

    // Stage D: Genuine LocalStack EventBridge Scheduler -> isolated SQS delivery
    const expectedSourceTag = `aws-proof:${resources.runId}`;
    if (ready && sqsClient && schedulerClient && resources.mainQueueUrl) {
      const schedStartMs = nowFn().getTime();
      try {
        const mainAttrs = (await sqsClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: resources.mainQueueUrl,
            AttributeNames: ['QueueArn'],
          })
        )) as { Attributes?: Record<string, string> };
        const mainQueueArn =
          mainAttrs.Attributes?.QueueArn ??
          `arn:aws:sqs:${region}:000000000000:${resources.mainQueueName}`;

        try {
          await schedulerClient.send(
            new CreateScheduleCommand({
              Name: resources.scheduleName,
              ScheduleExpression: 'rate(1 minute)',
              FlexibleTimeWindow: { Mode: 'OFF' },
              State: 'ENABLED',
              Target: {
                Arn: mainQueueArn,
                RoleArn: 'arn:aws:iam::000000000000:role/fog-scheduler-proof-role',
                Input: JSON.stringify({
                  type: 'MONITOR_TICK',
                  tickId: '<aws.scheduler.execution-id>',
                  scheduledAt: '<aws.scheduler.scheduled-time>',
                  source: expectedSourceTag,
                }),
              },
            })
          );
          ownedResources.scheduleCreatedByRun = true;
        } catch (err) {
          markUncertain(
            `schedule:${resources.scheduleName}`,
            `aws --endpoint-url=${safeLsEndpoint} scheduler get-schedule --name ${resources.scheduleName}`
          );
          throw err;
        }

        const createdSched = (await schedulerClient.send(
          new GetScheduleCommand({ Name: resources.scheduleName })
        )) as { Target?: { Arn?: string }; State?: string };
        if (createdSched.Target?.Arn !== mainQueueArn) {
          throw new Error(
            `Scheduler target ARN mismatch: expected ${mainQueueArn}, got ${String(createdSched.Target?.Arn)}`
          );
        }

        const deadlineMs = schedStartMs + schedulerTimeoutMs;
        let queuedCount = 0;
        while (nowFn().getTime() <= deadlineMs) {
          if (options.signal?.aborted) {
            throw new Error('AWS proof aborted while waiting for scheduler delivery');
          }
          const qAttrs = (await sqsClient.send(
            new GetQueueAttributesCommand({
              QueueUrl: resources.mainQueueUrl,
              AttributeNames: ['ApproximateNumberOfMessages'],
            })
          )) as { Attributes?: Record<string, string> };
          queuedCount = Number(qAttrs.Attributes?.ApproximateNumberOfMessages ?? 0);
          if (queuedCount >= 1) break;
          const remaining = deadlineMs - nowFn().getTime();
          if (remaining <= 0) break;
          await sleepFn(Math.min(pollIntervalMs, remaining), options.signal);
        }

        if (queuedCount < 1) {
          throw new Error(
            `Timed out after ${schedulerTimeoutMs} ms waiting for LocalStack Scheduler (${resources.scheduleName}) to deliver to SQS (${resources.mainQueueName}).`
          );
        }

        // Remove isolated schedule immediately and clear ownership ONLY after absence is verified
        const scheduleResourceId = `schedule:${resources.scheduleName}`;
        pushUnique(cleanup.attempted, scheduleResourceId);
        await schedulerClient.send(new DeleteScheduleCommand({ Name: resources.scheduleName }));
        pushUnique(cleanup.deleted, scheduleResourceId);
        try {
          await schedulerClient.send(new GetScheduleCommand({ Name: resources.scheduleName }));
          throw new Error(`Deleted schedule "${resources.scheduleName}" still exists`);
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
          ownedResources.scheduleCreatedByRun = false;
          pushUnique(cleanup.verifiedAbsent, scheduleResourceId);
        }

        evidence.schedulerDeliveryMs = Math.max(0, nowFn().getTime() - schedStartMs);
        stages.push({
          key: 'scheduler_delivered_tick',
          label: 'Scheduler delivered monitor tick to SQS',
          status: 'PASS',
          detail: `Schedule ${resources.scheduleName} queued correlated tick to ${resources.mainQueueName} in ${evidence.schedulerDeliveryMs} ms`,
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        stages.push({
          key: 'scheduler_delivered_tick',
          label: 'Scheduler delivered monitor tick to SQS',
          status: 'FAIL',
          detail: msg,
        });
        errors.push(`Scheduler delivery failed: ${msg}`);
      }
    }

    // Stage E: Genuine SQS poll -> Lambda-compatible monitorTick handler -> evaluate + policy + DynamoDB
    let firstTickScheduledAt: string | undefined;
    let firstLogicalTickId: string | undefined;
    if (ready && sqsClient && resources.mainQueueUrl && repos && scenario && createdJourney) {
      try {
        const pollFn = deps.pollSqsOnceFn ?? pollSqsOnce;
        let capturedCorrelationOk = false;
        let capturedMessageId = '';
        const evalWallNow = () => toIstIso(nowFn().toISOString());

        const tickHandler = createMonitorTickHandler({
          repos,
          coordinator: new SnapshotCoordinator(repos.snapshots, scenario),
          notificationSink: new ClaimedIntentSink(repos.notifications),
          nowIso: evalWallNow,
          bypassSnapshotCache: true,
          flushOutboxAfterCommit: false,
        });

        const pollRes = await pollFn({
          sqs: sqsClient as unknown as SQSClient,
          queueUrl: resources.mainQueueUrl,
          waitTimeSeconds: 2,
          visibilityTimeout: 15,
          handler: async (event) => {
            const rec = event.Records?.[0];
            if (rec) {
              capturedMessageId = rec.messageId;
              const body = JSON.parse(rec.body) as { type?: string; source?: string };
              capturedCorrelationOk =
                body.type === 'MONITOR_TICK' && body.source === expectedSourceTag;
            }
            if (!capturedCorrelationOk) {
              throw new Error(
                `SQS message correlation mismatch (expected source "${expectedSourceTag}")`
              );
            }
            return tickHandler(event);
          },
        });

        if (pollRes.receivedCount !== 1 || pollRes.processedCount !== 1 || pollRes.failedCount !== 0) {
          throw new Error(
            `SQS worker tick processing mismatch (received=${pollRes.receivedCount}, processed=${pollRes.processedCount}, failed=${pollRes.failedCount})`
          );
        }

        evidence.schedulerMessageId = capturedMessageId || undefined;
        stages.push({
          key: 'worker_processed_tick',
          label: 'Worker processed monitor tick',
          status: 'PASS',
          detail: 'Local SQS poller consumed Scheduler message and invoked Lambda-compatible monitorTickHandler',
        });

        const verifyEpoch = Math.floor(nowFn().getTime() / 1000);
        const persistedJourney = await repos.journeys.getById(createdJourney.journeyId);
        const riskHistory = await repos.risks.listByJourney(
          createdJourney.journeyId,
          50,
          verifyEpoch
        );
        const outboxItems = await repos.notifications.listByJourney(createdJourney.journeyId);

        if (!persistedJourney || !persistedJourney.lastRisk) {
          throw new Error('DynamoDB journey state missing evaluated lastRisk after monitor tick');
        }
        firstTickScheduledAt = persistedJourney.lastTickScheduledAt;
        firstLogicalTickId = persistedJourney.lastProcessedTickId;
        evidence.logicalTickId = firstLogicalTickId;
        evidence.riskLevel = persistedJourney.lastRisk.level;
        evidence.transferRequiredMinutes = persistedJourney.requiredTransferMinutes;
        evidence.observedSimulatedGapMinutes = persistedJourney.lastRisk.availableMinutes;
        evidence.riskMarginMinutes = persistedJourney.lastRisk.marginMinutes;
        evidence.historyCount = riskHistory.length;
        evidence.outboxCount = outboxItems.length;

        if (
          persistedJourney.lastRisk.level !== 'CRITICAL' ||
          persistedJourney.lastRisk.dataLabel !== 'SIMULATED' ||
          !firstLogicalTickId ||
          !firstTickScheduledAt
        ) {
          throw new Error(
            `Unexpected risk/state persistence (level=${persistedJourney.lastRisk.level}, label=${persistedJourney.lastRisk.dataLabel}, tick=${String(firstLogicalTickId)})`
          );
        }
        if (riskHistory.length !== 1) {
          throw new Error(`Expected 1 risk history item, found ${riskHistory.length}`);
        }
        const tickMarkerPresent = await repos.ticks.hasProcessedTick(
          createdJourney.journeyId,
          firstLogicalTickId
        );
        if (!tickMarkerPresent) {
          throw new Error('Expected DynamoDB tick deduplication record was not persisted');
        }
        if (outboxItems.length !== 1 || outboxItems[0]?.status !== 'PENDING') {
          throw new Error(
            `Expected 1 PENDING transactional outbox record, found count=${outboxItems.length} status=${String(outboxItems[0]?.status)}`
          );
        }

        stages.push({
          key: 'risk_engine_evaluated',
          label: 'Risk engine evaluated connection',
          status: 'PASS',
          detail: `${persistedJourney.lastRisk.level} (gap=${persistedJourney.lastRisk.availableMinutes}m vs req=${persistedJourney.requiredTransferMinutes}m, label=${persistedJourney.lastRisk.dataLabel})`,
        });
        stages.push({
          key: 'dynamodb_state_persisted',
          label: 'DynamoDB state persisted',
          status: 'PASS',
          detail: `Journey state, 1 history record, and tick marker ${firstLogicalTickId} saved`,
        });
        stages.push({
          key: 'outbox_created',
          label: 'Transactional outbox created',
          status: 'PASS',
          detail: `Outbox item ${outboxItems[0]!.notificationKey} persisted atomically as PENDING`,
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        if (!stages.some((s) => s.key === 'worker_processed_tick')) {
          stages.push({
            key: 'worker_processed_tick',
            label: 'Worker processed monitor tick',
            status: 'FAIL',
            detail: msg,
          });
        }
        errors.push(`Worker/handler verification failed: ${msg}`);
      }
    }

    // Stage F: Real Outbox Delivery + DashboardSink + In-Process Protected API Authorization
    if (ready && repos && createdJourney) {
      try {
        const outboxNow = toIstIso(new Date(nowFn().getTime() + 1000).toISOString());
        const dashSink = new DashboardSink(repos.notifications);
        const outboxSummary = await runOutboxOnce({
          repos,
          sink: dashSink,
          nowIso: () => outboxNow,
        });

        const postOutboxNotifs = await repos.notifications.listByJourney(createdJourney.journeyId);
        const dashItems = (await repos.notifications.listDashboardNotifications(createdJourney.journeyId))
          .items;
        if (
          outboxSummary.sentCount !== 1 ||
          postOutboxNotifs.length !== 1 ||
          postOutboxNotifs[0]?.status !== 'SENT' ||
          dashItems.length !== 1 ||
          dashItems[0]?.externalDeliveryStatus !== 'NOT_APPLICABLE_PHASE_4A'
        ) {
          throw new Error(
            `Outbox/Dashboard verification failed (sent=${outboxSummary.sentCount}, notifStatus=${String(postOutboxNotifs[0]?.status)}, dashCount=${dashItems.length})`
          );
        }

        evidence.dashboardNotificationCount = dashItems.length;
        evidence.notificationLevel = dashItems[0]!.level;
        stages.push({
          key: 'dashboard_delivered',
          label: 'Dashboard notification delivered',
          status: 'PASS',
          detail: `Outbox transitioned PENDING -> SENT via DashboardSink (${dashItems[0]!.level}, zero Telegram/external calls)`,
        });

        const api = (deps.apiHandlerFactory ?? createApiHandler)({
          repos,
          storageMode: 'dynamodb',
          nowIso: () => outboxNow,
        });

        const unauthRes: ApiGatewayResult = await api({
          httpMethod: 'GET',
          path: `/journeys/${createdJourney.journeyId}/notifications`,
        } satisfies ApiGatewayEventLike);
        const invalidRes: ApiGatewayResult = await api({
          httpMethod: 'GET',
          path: `/journeys/${createdJourney.journeyId}/notifications`,
          headers: { authorization: 'Bearer invalid_proof_token_0000' },
        });
        const authRes: ApiGatewayResult = await api({
          httpMethod: 'GET',
          path: `/journeys/${createdJourney.journeyId}/notifications`,
          headers: { authorization: `Bearer ${createdJourney.token}` },
        });

        evidence.protectedApiUnauthStatus = unauthRes.statusCode;
        evidence.protectedApiInvalidStatus = invalidRes.statusCode;
        evidence.protectedApiAuthorizedStatus = authRes.statusCode;

        if (unauthRes.statusCode !== 401 || invalidRes.statusCode !== 401 || authRes.statusCode !== 200) {
          throw new Error(
            `Protected API check failed (unauth=${unauthRes.statusCode}, invalid=${invalidRes.statusCode}, valid=${authRes.statusCode})`
          );
        }
        const parsedApiBody = JSON.parse(authRes.body) as {
          notifications: Array<{ status: string }>;
          dashboardNotifications: Array<{ level: string }>;
        };
        if (parsedApiBody.notifications.length !== 1 || parsedApiBody.dashboardNotifications.length !== 1) {
          throw new Error('Protected API did not return expected persisted notification records');
        }

        stages.push({
          key: 'protected_api_verified',
          label: 'Protected API authorization verified',
          status: 'PASS',
          detail:
            'In-process API handler rejected missing/invalid auth (401) and served authenticated notification (200)',
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        if (!stages.some((s) => s.key === 'dashboard_delivered')) {
          stages.push({
            key: 'dashboard_delivered',
            label: 'Dashboard notification delivered',
            status: 'FAIL',
            detail: msg,
          });
        } else {
          stages.push({
            key: 'protected_api_verified',
            label: 'Protected API authorization verified',
            status: 'FAIL',
            detail: msg,
          });
        }
        errors.push(`Outbox / API verification failed: ${msg}`);
      }
    }

    // Stage G: Controlled duplicate tick replay with full message & non-invasive repository instrumentation
    if (
      ready &&
      sqsClient &&
      resources.mainQueueUrl &&
      repos &&
      scenario &&
      createdJourney &&
      firstTickScheduledAt &&
      firstLogicalTickId
    ) {
      const origListDuePage = repos.journeys.listDuePage.bind(repos.journeys);
      const origClaimLease = repos.journeys.claimLease.bind(repos.journeys);
      const origCommitTick = repos.journeys.commitTickEvaluation.bind(repos.journeys);
      const origHasProcessedTick = repos.ticks.hasProcessedTick.bind(repos.ticks);

      try {
        const dupCheckEpoch = Math.floor(nowFn().getTime() / 1000);
        const journeyBeforeDup = await repos.journeys.getById(createdJourney.journeyId);
        const historyBefore = await repos.risks.listByJourney(
          createdJourney.journeyId,
          50,
          dupCheckEpoch
        );
        const notifsBefore = await repos.notifications.listByJourney(createdJourney.journeyId);
        const dashBefore = (await repos.notifications.listDashboardNotifications(createdJourney.journeyId))
          .items;
        if (!journeyBeforeDup) {
          throw new Error('Missing journey state before duplicate tick replay');
        }

        const expectedDupSource = `aws-proof-controlled-duplicate:${resources.runId}`;
        const expectedDupTickInputId = `dup-replay-${resources.runId}`;
        const replayDueIso = toIstIso(
          new Date(Math.max(Date.parse(journeyBeforeDup.nextCheckAt), nowFn().getTime()) + 1000).toISOString()
        );

        const sendDupRes = (await sqsClient.send(
          new SendMessageCommand({
            QueueUrl: resources.mainQueueUrl,
            MessageBody: JSON.stringify({
              type: 'MONITOR_TICK',
              tickId: expectedDupTickInputId,
              scheduledAt: firstTickScheduledAt,
              source: expectedDupSource,
            }),
          })
        )) as { MessageId?: string };

        // Non-invasive instrumentation around public RepoBundle interfaces to capture direct measured observations
        let observedDueJourneyIds: string[] = [];
        let leaseClaimsAttempted = 0;
        let commitsAttempted = 0;
        let tickCheckedBeforeReplay = await origHasProcessedTick(
          createdJourney.journeyId,
          firstLogicalTickId
        );
        let tickMarkerMatchedDuringReplay = false;

        repos.journeys.listDuePage = async (nowIso, limit, cursor) => {
          const page = await origListDuePage(nowIso, limit, cursor);
          observedDueJourneyIds.push(...page.items.map((j) => j.journeyId));
          return page;
        };
        repos.journeys.claimLease = async (...args) => {
          leaseClaimsAttempted += 1;
          return origClaimLease(...args);
        };
        repos.journeys.commitTickEvaluation = async (...args) => {
          commitsAttempted += 1;
          return origCommitTick(...args);
        };
        repos.ticks.hasProcessedTick = async (jId, tickId) => {
          const hit = await origHasProcessedTick(jId, tickId);
          if (jId === createdJourney.journeyId && tickId === firstLogicalTickId && hit) {
            tickMarkerMatchedDuringReplay = true;
          }
          return hit;
        };

        const baseHandler = createMonitorTickHandler({
          repos,
          coordinator: new SnapshotCoordinator(repos.snapshots, scenario),
          notificationSink: new ClaimedIntentSink(repos.notifications),
          nowIso: () => replayDueIso,
          bypassSnapshotCache: true,
          flushOutboxAfterCommit: false,
        });

        let dupMsgValidated = false;
        let resolvedDupTickId: string | undefined;

        const dupPoll = await (deps.pollSqsOnceFn ?? pollSqsOnce)({
          sqs: sqsClient as unknown as SQSClient,
          queueUrl: resources.mainQueueUrl,
          waitTimeSeconds: 2,
          visibilityTimeout: 15,
          handler: async (event) => {
            if ((event.Records?.length ?? 0) !== 1) {
              throw new Error(`Expected 1 duplicate replay message, received ${event.Records?.length ?? 0}`);
            }
            const rec = event.Records![0]!;
            if (sendDupRes.MessageId && rec.messageId !== sendDupRes.MessageId) {
              throw new Error(
                `Unexpected SQS message ID consumed during duplicate replay (expected ${sendDupRes.MessageId}, got ${rec.messageId})`
              );
            }
            const parsedBody = JSON.parse(rec.body) as {
              type?: string;
              tickId?: string;
              scheduledAt?: string;
              source?: string;
            };
            if (parsedBody.type !== 'MONITOR_TICK') {
              throw new Error(`Invalid duplicate replay event type: "${String(parsedBody.type)}"`);
            }
            if (parsedBody.source !== expectedDupSource) {
              throw new Error(
                `Duplicate replay source mismatch: expected "${expectedDupSource}", got "${String(parsedBody.source)}"`
              );
            }
            if (parsedBody.tickId !== expectedDupTickInputId) {
              throw new Error(
                `Duplicate replay input tickId mismatch: expected "${expectedDupTickInputId}", got "${String(parsedBody.tickId)}"`
              );
            }
            if (!parsedBody.scheduledAt || toUtcIso(parsedBody.scheduledAt) !== toUtcIso(firstTickScheduledAt)) {
              throw new Error(
                `Duplicate replay scheduledAt mismatch: expected "${firstTickScheduledAt}", got "${String(parsedBody.scheduledAt)}"`
              );
            }

            const derived = resolveLogicalTick({
              tickId: parsedBody.tickId,
              scheduledAt: parsedBody.scheduledAt,
              sqsSentTimestampMs: rec.attributes?.SentTimestamp,
            });
            resolvedDupTickId = derived.tickId;
            if (derived.tickId !== firstLogicalTickId) {
              throw new Error(
                `Derived duplicate logical tickId "${derived.tickId}" does not match original "${firstLogicalTickId}"`
              );
            }
            dupMsgValidated = true;
            return baseHandler(event);
          },
        });

        const journeyAfterDup = await repos.journeys.getById(createdJourney.journeyId);
        const historyAfter = await repos.risks.listByJourney(
          createdJourney.journeyId,
          50,
          Math.floor(nowFn().getTime() / 1000)
        );
        const notifsAfter = await repos.notifications.listByJourney(createdJourney.journeyId);
        const dashAfter = (await repos.notifications.listDashboardNotifications(createdJourney.journeyId))
          .items;

        const historyDelta = historyAfter.length - historyBefore.length;
        const notifDelta = notifsAfter.length - notifsBefore.length;
        const dashDelta = dashAfter.length - dashBefore.length;

        const journeyWasDue = observedDueJourneyIds.includes(createdJourney.journeyId);
        const priorEvidenceHit =
          journeyBeforeDup.lastProcessedTickId === firstLogicalTickId &&
          (tickCheckedBeforeReplay || tickMarkerMatchedDuringReplay);

        if (
          !dupMsgValidated ||
          dupPoll.receivedCount !== 1 ||
          dupPoll.processedCount !== 1 ||
          dupPoll.failedCount !== 0 ||
          !journeyWasDue ||
          !priorEvidenceHit ||
          leaseClaimsAttempted !== 0 ||
          commitsAttempted !== 0 ||
          historyDelta !== 0 ||
          notifDelta !== 0 ||
          dashDelta !== 0 ||
          journeyAfterDup?.lastProcessedTickId !== journeyBeforeDup.lastProcessedTickId ||
          journeyAfterDup?.nextCheckAt !== journeyBeforeDup.nextCheckAt
        ) {
          throw new Error(
            `Duplicate replay integrity failed (validated=${dupMsgValidated}, failed=${dupPoll.failedCount}, due=${journeyWasDue}, priorTick=${priorEvidenceHit}, leaseClaims=${leaseClaimsAttempted}, commits=${commitsAttempted}, deltas=${historyDelta}/${notifDelta}/${dashDelta})`
          );
        }

        evidence.duplicateReplayMessageMatched = dupMsgValidated;
        evidence.duplicateReplayDueCount = observedDueJourneyIds.length;
        evidence.duplicateReplayLogicalTickId = resolvedDupTickId;
        evidence.duplicateReplayPriorTickMarkerVerified = priorEvidenceHit;
        evidence.duplicateReplayLeaseClaimsAttempted = leaseClaimsAttempted;
        evidence.duplicateReplayCommitsAttempted = commitsAttempted;
        evidence.duplicateReplayHistoryDelta = historyDelta;
        evidence.duplicateReplayNotificationDelta = notifDelta;
        evidence.duplicateReplayDashboardDelta = dashDelta;
        evidence.duplicateReplayEvidenceKind = 'OBSERVED_IDEMPOTENT_BEHAVIOR';
        evidence.duplicateReplayNote =
          'Observed idempotent behavior: controlled SQS message matched original scheduledAt and logical tickId while journey was due (due=1); monitorTickHandler completed without batch failure, performing 0 lease claims, 0 commits, and 0 new history/notification/dashboard writes. Note: internal runMonitorTick skip counter is not exposed by the Lambda-shaped SqsBatchResponse.';

        stages.push({
          key: 'duplicate_tick_verified',
          label: 'Duplicate tick protection verified',
          status: 'PASS',
          detail: `Controlled replay (${resolvedDupTickId}) verified: due=1, leaseClaims=0, commits=0, historyDelta=0, notifDelta=0, dashDelta=0`,
        });
      } catch (err) {
        ready = false;
        const msg = safeRedact(err);
        stages.push({
          key: 'duplicate_tick_verified',
          label: 'Duplicate tick protection verified',
          status: 'FAIL',
          detail: msg,
        });
        errors.push(`Duplicate tick verification failed: ${msg}`);
      } finally {
        repos.journeys.listDuePage = origListDuePage;
        repos.journeys.claimLease = origClaimLease;
        repos.journeys.commitTickEvaluation = origCommitTick;
        repos.ticks.hasProcessedTick = origHasProcessedTick;
      }
    }
  } finally {
    // Stage H: Strict ownership-based cleanup using ONLY trusted local SDK configs/names + absence verification
    if (ownedResources.scheduleCreatedByRun && schedulerClient) {
      const id = `schedule:${resources.scheduleName}`;
      pushUnique(cleanup.attempted, id);
      try {
        try {
          await schedulerClient.send(new DeleteScheduleCommand({ Name: resources.scheduleName }));
          pushUnique(cleanup.deleted, id);
        } catch (delErr) {
          // Stage D may have already deleted the schedule before verification failed; still verify absence below.
          if (!isNotFoundError(delErr)) {
            throw delErr;
          }
        }
        try {
          await schedulerClient.send(new GetScheduleCommand({ Name: resources.scheduleName }));
          throw new Error(`Schedule "${resources.scheduleName}" still present after deletion`);
        } catch (vErr) {
          if (!isNotFoundError(vErr)) throw vErr;
          ownedResources.scheduleCreatedByRun = false;
          pushUnique(cleanup.verifiedAbsent, id);
        }
      } catch (err) {
        cleanup.failed.push({ resource: id, reason: safeRedact(err) });
        const recoveryCmd = `aws --endpoint-url=${safeLsEndpoint} scheduler delete-schedule --name ${resources.scheduleName}`;
        if (!cleanup.manualRecoveryCommands.includes(recoveryCmd)) {
          cleanup.manualRecoveryCommands.push(recoveryCmd);
        }
      }
    }

    const cleanupQueue = async (
      created: boolean,
      trustedUrl: string | undefined,
      queueName: string,
      kind: 'queue' | 'dlq'
    ) => {
      if (!created || !sqsClient) return;
      const id = `${kind}:${queueName}`;
      cleanup.attempted.push(id);
      const deleteUrl = trustedUrl ?? buildTrustedLocalQueueUrl(safeLsEndpoint, queueName);
      try {
        // Recover using validated local config/trustedUrl ONLY — never delete using raw untrusted returned URLs
        validateSafeLocalQueueUrl(deleteUrl, safeLsEndpoint, queueName);
        await sqsClient.send(new DeleteQueueCommand({ QueueUrl: deleteUrl }));
        cleanup.deleted.push(id);

        try {
          await sqsClient.send(new GetQueueUrlCommand({ QueueName: queueName }));
          throw new Error(`Queue "${queueName}" still exists after deletion`);
        } catch (vErr) {
          if (!isNotFoundError(vErr)) throw vErr;
          cleanup.verifiedAbsent.push(id);
        }
      } catch (err) {
        cleanup.failed.push({ resource: id, reason: safeRedact(err) });
        cleanup.manualRecoveryCommands.push(
          `aws --endpoint-url=${safeLsEndpoint} sqs delete-queue --queue-url ${deleteUrl}`
        );
      }
    };

    await cleanupQueue(
      ownedResources.mainQueueCreatedByRun,
      ownedResources.mainQueueTrustedUrl,
      resources.mainQueueName,
      'queue'
    );
    await cleanupQueue(
      ownedResources.dlqCreatedByRun,
      ownedResources.dlqTrustedUrl,
      resources.dlqName,
      'dlq'
    );

    if (ownedResources.tableCreatedByRun && ddbClients) {
      const id = `table:${resources.tableName}`;
      cleanup.attempted.push(id);
      try {
        await ddbClients.baseClient.send(new DeleteTableCommand({ TableName: resources.tableName }));
        cleanup.deleted.push(id);
        try {
          await ddbClients.baseClient.send(
            new DescribeTableCommand({ TableName: resources.tableName })
          );
          throw new Error(`Table "${resources.tableName}" still exists after deletion`);
        } catch (vErr) {
          if (!isNotFoundError(vErr)) throw vErr;
          cleanup.verifiedAbsent.push(id);
        }
      } catch (err) {
        cleanup.failed.push({ resource: id, reason: safeRedact(err) });
        cleanup.manualRecoveryCommands.push(
          `aws --endpoint-url=${safeDdbEndpoint} dynamodb delete-table --table-name ${resources.tableName}`
        );
      }
    }

    for (const [resId, recCmd] of uncertainOwnership.entries()) {
      cleanup.unverified.push(resId);
      cleanup.manualRecoveryCommands.push(recCmd);
    }

    if (cleanup.failed.length > 0) {
      cleanup.status = 'CLEANUP_FAILED';
      cleanup.succeeded = false;
    } else if (cleanup.unverified.length > 0) {
      cleanup.status = 'UNVERIFIED_OWNERSHIP';
      cleanup.succeeded = false;
    } else if (cleanup.attempted.length === 0) {
      cleanup.status = 'NOTHING_CREATED';
      cleanup.succeeded = true;
    } else {
      cleanup.status = 'DELETED_AND_VERIFIED';
      cleanup.succeeded = true;
    }

    const cleanupDetail =
      cleanup.status === 'NOTHING_CREATED'
        ? 'No proof resources required cleanup'
        : cleanup.status === 'DELETED_AND_VERIFIED'
          ? `Deleted and verified absence of ${cleanup.verifiedAbsent.length} proof resource(s)`
          : cleanup.status === 'UNVERIFIED_OWNERSHIP'
            ? `Unverified ownership for possible orphan(s): ${cleanup.unverified.join(', ')}`
            : `Cleanup failed for: ${cleanup.failed.map((f) => `${f.resource} (${f.reason})`).join('; ')}`;

    stages.push({
      key: 'cleanup_completed',
      label: 'Temporary resources cleaned up',
      status: cleanup.succeeded ? 'PASS' : 'FAIL',
      detail: cleanupDetail,
    });
  }

  // Final report is ALWAYS assembled AFTER finally completes so FINAL RESULT reflects cleanup & every stage!
  evidence.elapsedMs = Math.max(0, nowFn().getTime() - startedAtMs);
  const allRequiredStages = stages.filter((s) => s.status === 'FAIL').length === 0;
  const overallResult: 'PASS' | 'FAIL' =
    allRequiredStages && errors.length === 0 && cleanup.succeeded && stages.length === 12
      ? 'PASS'
      : 'FAIL';

  return {
    runId: resources.runId,
    overallResult,
    environment: 'LOCAL_AWS_EMULATION',
    dataLabel: 'SIMULATED',
    executionNote:
      'Local AWS emulation proof: LocalStack EventBridge Scheduler -> LocalStack SQS -> local Node worker -> Lambda-compatible monitorTick handler -> DynamoDB Local -> transactional outbox -> DashboardSink -> in-process protected API handler. Not a deployed AWS cloud environment.',
    endpoints: {
      dynamodb: safeDdbEndpoint,
      localstack: safeLsEndpoint,
      region,
    },
    resources,
    stages,
    evidence,
    cleanup,
    errors,
    limitations: [
      'Local Node worker invokes the Lambda-compatible monitorTick handler directly; LocalStack Community is not claimed to run remote AWS Lambda cloud execution.',
      'API authorization and retrieval verification invokes the API handler in-process, not through deployed AWS API Gateway.',
      'Train snapshots are deterministic SIMULATED inputs (no live RailRadar HTTP requests and no Telegram Bot API calls).',
      'Duplicate replay observes idempotent handler completion and zero repo/state mutations; internal runMonitorTick skip counter is not exposed by SqsBatchResponse.',
      'Process-crash / SIGKILL / power loss may bypass the finally cleanup block.',
    ],
  };
}

export function formatAwsProofHumanReport(report: AwsProofReport): string {
  const lines: string[] = [
    'FOG MODE | AWS EVENT-DRIVEN PROOF',
    `Run ID: ${report.runId}`,
    'Environment: Local AWS emulation (DynamoDB Local + LocalStack)',
    `Train data: ${report.dataLabel}`,
    '',
  ];

  for (const s of report.stages) {
    lines.push(`[${s.status}] ${s.label} (${s.detail})`);
  }

  lines.push('');
  lines.push(`FINAL RESULT: ${report.overallResult}`);
  lines.push(
    `Evidence: trainPair=${report.evidence.trainPair} @ ${report.evidence.interchange} -> ${report.evidence.destination}, risk=${report.evidence.riskLevel ?? 'N/A'}, reqTransfer=${report.evidence.transferRequiredMinutes ?? 'N/A'}m, simGap=${report.evidence.observedSimulatedGapMinutes ?? 'N/A'}m, notifications=${report.evidence.dashboardNotificationCount ?? 0}, dupDue=${report.evidence.duplicateReplayDueCount ?? 'N/A'}, dupLeaseClaims=${report.evidence.duplicateReplayLeaseClaimsAttempted ?? 'N/A'}, dupCommits=${report.evidence.duplicateReplayCommitsAttempted ?? 'N/A'}, dupDeltas=${report.evidence.duplicateReplayHistoryDelta ?? 'N/A'}/${report.evidence.duplicateReplayNotificationDelta ?? 'N/A'}/${report.evidence.duplicateReplayDashboardDelta ?? 'N/A'}, schedulerMs=${report.evidence.schedulerDeliveryMs ?? 'N/A'}, totalMs=${report.evidence.elapsedMs}`
  );
  if (report.evidence.duplicateReplayNote) {
    lines.push(`Duplicate Replay Evidence: ${report.evidence.duplicateReplayNote}`);
  }
  lines.push(
    `Resources: table=${report.resources.tableName}, queue=${report.resources.mainQueueName}, dlq=${report.resources.dlqName}, schedule=${report.resources.scheduleName}`
  );
  lines.push(
    `Cleanup: status=${report.cleanup.status}, succeeded=${report.cleanup.succeeded} (deleted=${report.cleanup.deleted.length}, verifiedAbsent=${report.cleanup.verifiedAbsent.length}, unverified=${report.cleanup.unverified.length}, failed=${report.cleanup.failed.length})`
  );
  if (report.cleanup.manualRecoveryCommands.length > 0) {
    lines.push('Manual recovery commands:');
    for (const cmd of report.cleanup.manualRecoveryCommands) {
      lines.push(`  ${cmd}`);
    }
  }
  return lines.join('\n');
}
