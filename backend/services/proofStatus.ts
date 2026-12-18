import {
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  type AttributeDefinition,
  type DynamoDBClient,
  type GlobalSecondaryIndexDescription,
  type KeySchemaElement,
} from '@aws-sdk/client-dynamodb';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  B4_PROOF_MAX_CAP,
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetState,
  type ProofCampaignRecord,
  type WatchdogHealthSummary,
  type WatchdogState,
} from '../../shared/types';
import { DEFAULT_TABLE_NAME } from '../repositories/bootstrap';
import { createDynamoClients, resolveSafeLocalDynamoEndpoint } from '../repositories/dynamoClient';
import { DynamoBudgetRepo, DynamoProofCampaignRepo, DynamoWatchdogRepo } from '../repositories/dynamoRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { toIstIso } from './normaliser';
import {
  DEFAULT_B4_CAMPAIGN_KEY,
  readProofMetadataFile,
  resolveDefaultProofMetadataPath,
  type ProofMetadataReadResult,
} from './proofCampaign';
import { isValidNonPlaceholderApiKey } from './providerFactory';
import { evaluateWatchdogHealth } from './watchdogHealth';

export type ProofReadinessState =
  | 'OFFLINE_READY'
  | 'INFRASTRUCTURE_READY'
  | 'LIVE_READY'
  | 'MONITORING_ACTIVE';

export const PROOF_STATUS_EXIT_CODES = {
  OK: 0,
  SAFETY_FAILURE: 1,
  INFRASTRUCTURE_INCOMPLETE: 2,
} as const;

export type ProofStatusExitCode =
  (typeof PROOF_STATUS_EXIT_CODES)[keyof typeof PROOF_STATUS_EXIT_CODES];

const ALLOWED_LOCALSTACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  'localstack',
  'localstack-practice',
]);

export function resolveSafeLocalStackEndpoint(explicitEndpoint?: string): string {
  const endpoint = (
    explicitEndpoint ??
    process.env.SQS_ENDPOINT ??
    process.env.AWS_ENDPOINT_URL ??
    'http://127.0.0.1:4566'
  ).trim();
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported LocalStack protocol: "${parsed.protocol}"`);
  }
  if (!ALLOWED_LOCALSTACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local LocalStack endpoint host "${parsed.hostname}". proof:status only inspects local infrastructure.`
    );
  }
  return endpoint;
}

function hasKeySchema(
  schema: KeySchemaElement[] | undefined,
  hashName: string,
  rangeName: string
): boolean {
  if (!schema || schema.length !== 2) return false;
  return Boolean(
    schema.find((k) => k.AttributeName === hashName && k.KeyType === 'HASH') &&
      schema.find((k) => k.AttributeName === rangeName && k.KeyType === 'RANGE')
  );
}

function hasStringAttr(defs: AttributeDefinition[] | undefined, name: string): boolean {
  return Boolean(defs?.some((d) => d.AttributeName === name && d.AttributeType === 'S'));
}

function isValidTableShape(params: {
  keySchema?: KeySchemaElement[];
  attrDefs?: AttributeDefinition[];
  gsis?: GlobalSecondaryIndexDescription[];
}): { primaryKeyValid: boolean; gsi1Valid: boolean } {
  const primaryKeyValid =
    hasKeySchema(params.keySchema, 'PK', 'SK') &&
    hasStringAttr(params.attrDefs, 'PK') &&
    hasStringAttr(params.attrDefs, 'SK');
  const gsi1 = params.gsis?.find((g) => g.IndexName === 'GSI1');
  const gsi1Valid = Boolean(
    gsi1 &&
      hasKeySchema(gsi1.KeySchema, 'gsi1pk', 'gsi1sk') &&
      hasStringAttr(params.attrDefs, 'gsi1pk') &&
      hasStringAttr(params.attrDefs, 'gsi1sk')
  );
  return { primaryKeyValid, gsi1Valid };
}

function isNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: string }).name ?? '';
  return (
    name === 'ResourceNotFoundException' ||
    name === 'QueueDoesNotExist' ||
    name === 'AWS.SimpleQueueService.NonExistentQueue'
  );
}

export interface ProofStatusReport {
  checkedAtIso: string;
  readiness: ProofReadinessState;
  exitCode: ProofStatusExitCode;
  scheduledMonitoringConfigured: boolean;
  workerActivityVerified: boolean;
  watchdogHealth?: WatchdogHealthSummary;
  liveBlockers: string[];
  verificationSources: {
    inferredFromEnvironment: string[];
    probedFromInfrastructure: string[];
  };
  general: {
    profile: string;
    storageMode: string;
    providerMode: string;
    liveOptIn: boolean;
    b4ProofFlag: boolean;
    b4ProofRunIdSet: boolean;
    railRadarKeyPresent: boolean;
    telegramBotTokenPresent: boolean;
    telegramBotUsername: string | null;
    gitignoreProtected: boolean;
    missingGitignoreRules: string[];
    metadata: {
      present: boolean;
      valid: boolean;
      status?: 'OPEN' | 'CLOSED';
      runId?: string;
      cap?: number;
      cycleKey?: string;
      baselineMonthlyUsed?: number;
      error?: string;
    };
  };
  dynamodb: {
    endpoint: string;
    safeLocalEndpoint: boolean;
    tableName: string;
    reachable: boolean;
    tableExists: boolean;
    tableStatus?: string;
    primaryKeyValid: boolean;
    gsi1Valid: boolean;
    ttlEnabled: boolean;
    budget?: BudgetState;
    proofCampaign?: {
      present: boolean;
      record: ProofCampaignRecord | null;
      remainingAttempts: number | null;
      effectiveAllowance: number | null;
      consistentWithMetadata: boolean;
    };
    watchdog?: WatchdogState;
    telegramPoller?: {
      nextOffset: number;
      leaseActive: boolean;
      leaseOwner?: string;
      leaseExpiresAt?: string;
    };
    error?: string;
  };
  localstack: {
    endpoint: string;
    safeLocalEndpoint: boolean;
    reachable: boolean;
    scheduler: {
      name: string;
      exists: boolean;
      state: 'ENABLED' | 'DISABLED' | 'MISSING' | 'UNREACHABLE';
      scheduleExpression?: string;
    };
    mainQueue: {
      name: string;
      exists: boolean;
      visibleDepth?: number;
      inFlightDepth?: number;
      hasRedrivePolicy: boolean;
    };
    dlq: {
      name: string;
      exists: boolean;
      visibleDepth?: number;
    };
    error?: string;
  };
  safetyErrors: string[];
  missingInfrastructure: string[];
  warnings: string[];
  remediationCommands: string[];
}

export interface ProofStatusInspectDeps {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  gitignorePath?: string;
  metadataPath?: string;
  tableName?: string;
  ddbEndpoint?: string;
  localstackEndpoint?: string;
  dynamoProbe?: (params: {
    endpoint: string;
    tableName: string;
    cycleKey: string;
    nowIso: string;
  }) => Promise<{
    reachable: boolean;
    tableExists: boolean;
    tableStatus?: string;
    primaryKeyValid: boolean;
    gsi1Valid: boolean;
    ttlEnabled: boolean;
    budget?: BudgetState;
    campaign?: ProofCampaignRecord | null;
    watchdog?: WatchdogState;
    telegramPoller?: {
      nextOffset: number;
      leaseActive: boolean;
      leaseOwner?: string;
      leaseExpiresAt?: string;
    };
    error?: string;
  }>;
  localstackProbe?: (params: {
    endpoint: string;
    region: string;
    scheduleName: string;
  }) => Promise<{
    reachable: boolean;
    scheduler: ProofStatusReport['localstack']['scheduler'];
    mainQueue: ProofStatusReport['localstack']['mainQueue'];
    dlq: ProofStatusReport['localstack']['dlq'];
    error?: string;
  }>;
}

const REQUIRED_GITIGNORE_RULES = [
  '.env',
  'backend/samples/private/',
  'docs/ROADMAP.md',
];

function checkGitignore(gitignorePath: string): {
  protectedAll: boolean;
  missing: string[];
} {
  if (!existsSync(gitignorePath)) {
    return { protectedAll: false, missing: [...REQUIRED_GITIGNORE_RULES] };
  }
  const lines = readFileSync(gitignorePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  const missing: string[] = [];
  for (const rule of REQUIRED_GITIGNORE_RULES) {
    const cleanRule = rule.replace(/\/$/, '');
    const matched = lines.some((l) => {
      const cleanLine = l.replace(/\/$/, '');
      return cleanLine === cleanRule || cleanLine === `/${cleanRule}` || l === rule;
    });
    if (!matched) {
      missing.push(rule);
    }
  }
  return { protectedAll: missing.length === 0, missing };
}

async function defaultDynamoProbe(params: {
  endpoint: string;
  tableName: string;
  cycleKey: string;
  nowIso: string;
  baseClient?: DynamoDBClient;
  docClient?: DynamoDBDocumentClient;
}) {
  const clients =
    params.baseClient && params.docClient
      ? { baseClient: params.baseClient, docClient: params.docClient }
      : createDynamoClients({ endpoint: params.endpoint });

  try {
    let tableDesc;
    try {
      tableDesc = await clients.baseClient.send(
        new DescribeTableCommand({ TableName: params.tableName })
      );
    } catch (err) {
      if (isNotFoundError(err)) {
        return {
          reachable: true,
          tableExists: false,
          primaryKeyValid: false,
          gsi1Valid: false,
          ttlEnabled: false,
        };
      }
      throw err;
    }

    const shape = isValidTableShape({
      keySchema: tableDesc.Table?.KeySchema,
      attrDefs: tableDesc.Table?.AttributeDefinitions,
      gsis: tableDesc.Table?.GlobalSecondaryIndexes,
    });
    const ttlRes = await clients.baseClient.send(
      new DescribeTimeToLiveCommand({ TableName: params.tableName })
    );
    const ttlStatus = ttlRes.TimeToLiveDescription?.TimeToLiveStatus;
    const ttlAttr = ttlRes.TimeToLiveDescription?.AttributeName;
    const ttlEnabled = (ttlStatus === 'ENABLED' || ttlStatus === 'ENABLING') && ttlAttr === 'ttl';

    const budgetRepo = new DynamoBudgetRepo(clients.docClient, params.tableName);
    const campaignRepo = new DynamoProofCampaignRepo(clients.docClient, params.tableName);
    const watchdogRepo = new DynamoWatchdogRepo(clients.docClient, params.tableName);

    const [budget, campaign, watchdog, offsetRes, leaseRes] = await Promise.all([
      budgetRepo.get(params.cycleKey, DEFAULT_BUDGET_LIMIT, DEFAULT_RESERVE_FLOOR),
      campaignRepo.get(DEFAULT_B4_CAMPAIGN_KEY),
      watchdogRepo.getState(),
      clients.docClient.send(
        new GetCommand({
          TableName: params.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'OFFSET' },
          ConsistentRead: true,
        })
      ),
      clients.docClient.send(
        new GetCommand({
          TableName: params.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
          ConsistentRead: true,
        })
      ),
    ]);

    const nextOffset =
      typeof offsetRes.Item?.nextOffset === 'number' ? offsetRes.Item.nextOffset : 0;
    const leaseExp =
      typeof leaseRes.Item?.leaseExpiresAt === 'string' ? leaseRes.Item.leaseExpiresAt : undefined;
    const leaseOwner =
      typeof leaseRes.Item?.ownerId === 'string' ? leaseRes.Item.ownerId : undefined;
    const leaseActive = Boolean(
      leaseExp && Date.parse(leaseExp) > Date.parse(params.nowIso) && leaseOwner
    );

    return {
      reachable: true,
      tableExists: true,
      tableStatus: tableDesc.Table?.TableStatus,
      primaryKeyValid: shape.primaryKeyValid,
      gsi1Valid: shape.gsi1Valid,
      ttlEnabled,
      budget,
      campaign,
      watchdog,
      telegramPoller: {
        nextOffset,
        leaseActive,
        ...(leaseOwner ? { leaseOwner } : {}),
        ...(leaseExp ? { leaseExpiresAt: leaseExp } : {}),
      },
    };
  } catch (err) {
    return {
      reachable: false,
      tableExists: false,
      primaryKeyValid: false,
      gsi1Valid: false,
      ttlEnabled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function defaultLocalstackProbe(params: {
  endpoint: string;
  region: string;
  scheduleName: string;
}) {
  const creds = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  };
  const scheduler = new SchedulerClient({
    region: params.region,
    endpoint: params.endpoint,
    credentials: creds,
  });
  const sqs = new SQSClient({
    region: params.region,
    endpoint: params.endpoint,
    credentials: creds,
  });

  const probeQueue = async (queueName: string) => {
    const queueUrl = `${params.endpoint.replace(/\/$/, '')}/000000000000/${queueName}`;
    try {
      const attrs = await sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: queueUrl,
          AttributeNames: [
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible',
            'RedrivePolicy',
          ],
        })
      );
      return {
        reachable: true,
        exists: true,
        visibleDepth: Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0),
        inFlightDepth: Number(attrs.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
        hasRedrivePolicy: Boolean(attrs.Attributes?.RedrivePolicy),
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return {
          reachable: true,
          exists: false,
          hasRedrivePolicy: false,
        };
      }
      throw err;
    }
  };

  try {
    let schedRes: {
      exists: boolean;
      state: 'ENABLED' | 'DISABLED' | 'MISSING' | 'UNREACHABLE';
      scheduleExpression?: string;
    };
    try {
      const got = await scheduler.send(new GetScheduleCommand({ Name: params.scheduleName }));
      schedRes = {
        exists: true,
        state: got.State === 'ENABLED' ? 'ENABLED' : 'DISABLED',
        scheduleExpression: got.ScheduleExpression,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        schedRes = { exists: false, state: 'MISSING' };
      } else {
        throw err;
      }
    }

    const [mainQ, dlqQ] = await Promise.all([
      probeQueue('fog-monitor'),
      probeQueue('fog-monitor-dlq'),
    ]);

    return {
      reachable: true,
      scheduler: {
        name: params.scheduleName,
        ...schedRes,
      },
      mainQueue: {
        name: 'fog-monitor',
        exists: mainQ.exists,
        visibleDepth: mainQ.visibleDepth,
        inFlightDepth: mainQ.inFlightDepth,
        hasRedrivePolicy: mainQ.hasRedrivePolicy,
      },
      dlq: {
        name: 'fog-monitor-dlq',
        exists: dlqQ.exists,
        visibleDepth: dlqQ.visibleDepth,
      },
    };
  } catch (err) {
    return {
      reachable: false,
      scheduler: {
        name: params.scheduleName,
        exists: false,
        state: 'UNREACHABLE' as const,
      },
      mainQueue: {
        name: 'fog-monitor',
        exists: false,
        hasRedrivePolicy: false,
      },
      dlq: {
        name: 'fog-monitor-dlq',
        exists: false,
      },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Performs a strictly read-only health and readiness check across env, DynamoDB Local,
 * B4 campaign consistency, and LocalStack SQS/EventBridge Scheduler without consuming quota or mutating state.
 */
export async function inspectProofStatus(
  deps: ProofStatusInspectDeps = {}
): Promise<ProofStatusReport> {
  const env = deps.env ?? process.env;
  const nowDate = deps.now ? deps.now() : new Date();
  const checkedAtIso = toIstIso(nowDate.toISOString());
  const resetDay = Number(env.RAILRADAR_RESET_DAY ?? 14);
  const cycleKey = resolveBudgetCycleKey(checkedAtIso, resetDay);

  const profile = (env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase() || 'demo';
  const storageMode = (env.FOGMODE_STORAGE ?? 'dynamodb').trim().toLowerCase() || 'dynamodb';
  const providerMode = (env.FOGMODE_PROVIDER ?? '').trim().toLowerCase() || 'default';
  const liveOptIn = (env.FOGMODE_ENABLE_LIVE_RAILRADAR ?? '').trim().toLowerCase() === 'true';
  const b4ProofFlag = (env.FOGMODE_B4_PROOF ?? '').trim().toLowerCase() === 'true';
  const b4ProofRunId = (env.FOGMODE_B4_PROOF_RUN_ID ?? '').trim();
  const railRadarKeyPresent = isValidNonPlaceholderApiKey(env.RAILRADAR_API_KEY);
  const rawTgToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const telegramBotTokenPresent =
    rawTgToken.length > 0 && !rawTgToken.startsWith('replace_with_');
  const telegramBotUsername = (env.TELEGRAM_BOT_USERNAME ?? '').trim() || null;

  const gitignorePath = deps.gitignorePath ?? path.resolve(process.cwd(), '.gitignore');
  const gitignoreCheck = checkGitignore(gitignorePath);

  const metadataPath = deps.metadataPath ?? resolveDefaultProofMetadataPath();
  const metaRes: ProofMetadataReadResult = readProofMetadataFile(metadataPath);
  const metadataSummary: ProofStatusReport['general']['metadata'] =
    metaRes.status === 'ABSENT'
      ? { present: false, valid: false }
      : metaRes.status === 'INVALID'
        ? { present: true, valid: false, error: metaRes.error }
        : {
            present: true,
            valid: true,
            status: metaRes.metadata.status,
            runId: metaRes.metadata.runId,
            cap: metaRes.metadata.cap,
            cycleKey: metaRes.metadata.cycleKey,
            baselineMonthlyUsed: metaRes.metadata.baselineMonthlyUsed,
          };

  const tableName = (deps.tableName ?? env.DYNAMODB_TABLE_NAME ?? DEFAULT_TABLE_NAME).trim();
  const rawDdbEndpoint = (deps.ddbEndpoint ?? env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000').trim();
  const rawLsEndpoint = (
    deps.localstackEndpoint ??
    env.SQS_ENDPOINT ??
    env.AWS_ENDPOINT_URL ??
    'http://127.0.0.1:4566'
  ).trim();
  const region = (env.AWS_REGION ?? 'us-east-1').trim() || 'us-east-1';
  const scheduleName = (env.SCHEDULER_NAME ?? 'fog-monitor-1m').trim() || 'fog-monitor-1m';

  const safetyErrors: string[] = [];
  const missingInfrastructure: string[] = [];
  const warnings: string[] = [];
  const remediation = new Set<string>();

  if (!gitignoreCheck.protectedAll) {
    safetyErrors.push(
      `GITIGNORE_EXCLUSION_MISSING: ${gitignoreCheck.missing.join(', ')} missing from .gitignore`
    );
  }
  if (metaRes.status === 'INVALID') {
    safetyErrors.push(`PROOF_METADATA_INVALID: ${metaRes.error}`);
  }

  let safeDdb = false;
  let safeDdbUrl = rawDdbEndpoint;
  try {
    safeDdbUrl = resolveSafeLocalDynamoEndpoint(rawDdbEndpoint);
    safeDdb = true;
  } catch (err) {
    safetyErrors.push(
      `UNSAFE_DYNAMO_ENDPOINT: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let safeLs = false;
  let safeLsUrl = rawLsEndpoint;
  try {
    safeLsUrl = resolveSafeLocalStackEndpoint(rawLsEndpoint);
    safeLs = true;
  } catch (err) {
    safetyErrors.push(
      `UNSAFE_LOCALSTACK_ENDPOINT: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const ddbResult = safeDdb
    ? await (deps.dynamoProbe ?? defaultDynamoProbe)({
        endpoint: safeDdbUrl,
        tableName,
        cycleKey,
        nowIso: checkedAtIso,
      })
    : {
        reachable: false,
        tableExists: false,
        primaryKeyValid: false,
        gsi1Valid: false,
        ttlEnabled: false,
        error: 'Blocked non-local DynamoDB endpoint.',
      };

  const lsResult = safeLs
    ? await (deps.localstackProbe ?? defaultLocalstackProbe)({
        endpoint: safeLsUrl,
        region,
        scheduleName,
      })
    : {
        reachable: false,
        scheduler: { name: scheduleName, exists: false, state: 'UNREACHABLE' as const },
        mainQueue: { name: 'fog-monitor', exists: false, hasRedrivePolicy: false },
        dlq: { name: 'fog-monitor-dlq', exists: false },
        error: 'Blocked non-local LocalStack endpoint.',
      };

  // Validate DynamoDB table, budget, and campaign state
  if (safeDdb && !ddbResult.reachable) {
    missingInfrastructure.push(`DynamoDB Local unreachable at ${safeDdbUrl}`);
    remediation.add('Start Docker Desktop / dynamodb-practice container on 127.0.0.1:8000.');
  } else if (ddbResult.reachable) {
    if (!ddbResult.tableExists || !ddbResult.primaryKeyValid || !ddbResult.gsi1Valid || !ddbResult.ttlEnabled) {
      missingInfrastructure.push(
        `DynamoDB table "${tableName}" missing or incomplete (exists=${ddbResult.tableExists}, gsi1=${ddbResult.gsi1Valid}, ttl=${ddbResult.ttlEnabled})`
      );
      remediation.add('npm run ddb:bootstrap');
    }

    if (ddbResult.tableExists) {
      const budget = ddbResult.budget;
      if (!budget || !budget.isSynced) {
        missingInfrastructure.push(`Monthly RailRadar budget not synced for cycle ${cycleKey}`);
        remediation.add('npm run budget:sync -- --used <CURRENT_USED> --limit 500 --reserve 150');
      } else {
        if (budget.reserveFloor < DEFAULT_RESERVE_FLOOR) {
          safetyErrors.push(
            `BUDGET_RESERVE_BELOW_MIN: reserveFloor=${budget.reserveFloor} < ${DEFAULT_RESERVE_FLOOR}`
          );
        }
        if (budget.usableRemaining <= 0) {
          safetyErrors.push(
            `BUDGET_EXHAUSTED: usableRemaining=${budget.usableRemaining} (reserve floor ${budget.reserveFloor} reached)`
          );
        }
      }
    }
  }

  // Validate campaign consistency against DB, disk metadata, and env
  const campaign = ddbResult.campaign ?? null;
  let consistentWithMetadata = false;
  if (campaign && metaRes.status === 'VALID') {
    const m = metaRes.metadata;
    consistentWithMetadata =
      m.campaignKey === campaign.campaignKey &&
      m.runId === campaign.runId &&
      m.status === campaign.status &&
      m.cap === campaign.cap &&
      m.cycleKey === campaign.cycleKey &&
      m.baselineMonthlyUsed === campaign.baselineMonthlyUsed;
    if (!consistentWithMetadata) {
      safetyErrors.push('PROOF_METADATA_MISMATCH: live-proof-run.json disagrees with DynamoDB campaign');
    }
  } else if (campaign?.status === 'OPEN' && metaRes.status === 'ABSENT') {
    consistentWithMetadata = false;
    safetyErrors.push(
      'PROOF_METADATA_MISSING: live-proof-run.json is absent while PROOF_CAMPAIGN#B4 is OPEN'
    );
  } else if (!campaign && metaRes.status === 'VALID' && metaRes.metadata.status === 'OPEN') {
    consistentWithMetadata = false;
    safetyErrors.push(
      'PROOF_CAMPAIGN_MISSING: live-proof-run.json is OPEN but DynamoDB PROOF_CAMPAIGN#B4 is missing'
    );
  } else if (!campaign && metaRes.status === 'ABSENT') {
    // Absence of both campaign and disk metadata is normal before `proof:begin` (INFRASTRUCTURE_READY).
    consistentWithMetadata = false;
  }

  if (campaign?.status === 'OPEN') {
    if (campaign.cap < 1 || campaign.cap > B4_PROOF_MAX_CAP) {
      safetyErrors.push(`PROOF_CAMPAIGN_INVALID_CAP: cap=${campaign.cap}`);
    }
    if (campaign.cycleKey !== cycleKey) {
      safetyErrors.push(
        `PROOF_CAMPAIGN_CYCLE_MISMATCH: campaign cycle ${campaign.cycleKey} != current cycle ${cycleKey}`
      );
    }
    if (campaign.usedAttempts >= campaign.cap) {
      safetyErrors.push(
        `PROOF_CAMPAIGN_CAP_REACHED: usedAttempts=${campaign.usedAttempts}/${campaign.cap}`
      );
    }
    if (ddbResult.budget && ddbResult.budget.used < campaign.baselineMonthlyUsed) {
      safetyErrors.push(
        `BUDGET_BASELINE_RESET: budget.used=${ddbResult.budget.used} < baseline=${campaign.baselineMonthlyUsed}`
      );
    }
    if (b4ProofRunId && b4ProofRunId !== campaign.runId) {
      safetyErrors.push(
        `PROOF_RUN_ID_ENV_MISMATCH: env FOGMODE_B4_PROOF_RUN_ID != DynamoDB runId`
      );
    }
  } else if (b4ProofFlag || b4ProofRunId) {
    safetyErrors.push(
      'B4_PROOF_FLAG_ACTIVE_WITHOUT_OPEN_CAMPAIGN: FOGMODE_B4_PROOF env is set but no OPEN B4 campaign exists'
    );
  }

  // Validate LocalStack
  if (safeLs && !lsResult.reachable) {
    missingInfrastructure.push(`LocalStack unreachable at ${safeLsUrl}`);
    remediation.add('Start Docker Desktop / localstack-practice container on 127.0.0.1:4566.');
  } else if (lsResult.reachable) {
    if (!lsResult.scheduler.exists || !lsResult.mainQueue.exists || !lsResult.dlq.exists) {
      missingInfrastructure.push(
        `LocalStack resources incomplete (schedule=${lsResult.scheduler.exists}, fog-monitor=${lsResult.mainQueue.exists}, fog-monitor-dlq=${lsResult.dlq.exists})`
      );
      remediation.add('npm run aws:bootstrap');
    } else if (!lsResult.mainQueue.hasRedrivePolicy) {
      missingInfrastructure.push('fog-monitor SQS queue is missing RedrivePolicy to fog-monitor-dlq');
      remediation.add('npm run aws:bootstrap');
    }
    if ((lsResult.mainQueue.visibleDepth ?? 0) > 0) {
      warnings.push(
        `fog-monitor queue currently holds ${lsResult.mainQueue.visibleDepth} visible message(s) (not purged).`
      );
    }
    if ((lsResult.dlq.visibleDepth ?? 0) > 0) {
      warnings.push(
        `fog-monitor-dlq currently holds ${lsResult.dlq.visibleDepth} dead-letter message(s).`
      );
    }
  }

  const infraReady =
    safeDdb &&
    safeLs &&
    ddbResult.reachable &&
    ddbResult.tableExists &&
    ddbResult.primaryKeyValid &&
    ddbResult.gsi1Valid &&
    ddbResult.ttlEnabled &&
    Boolean(ddbResult.budget?.isSynced) &&
    (ddbResult.budget?.reserveFloor ?? 0) >= DEFAULT_RESERVE_FLOOR &&
    (ddbResult.budget?.usableRemaining ?? 0) > 0 &&
    lsResult.reachable &&
    lsResult.scheduler.exists &&
    lsResult.mainQueue.exists &&
    lsResult.mainQueue.hasRedrivePolicy &&
    lsResult.dlq.exists;

  const liveBlockers: string[] = [];
  if (profile !== 'aws-local') {
    liveBlockers.push(`FOGMODE_PROFILE="${profile}" is incompatible for local B4 live proof (expected "aws-local").`);
  }
  if (storageMode !== 'dynamodb') {
    liveBlockers.push(`FOGMODE_STORAGE="${storageMode}" is incompatible for DynamoDB B4 live proof (expected "dynamodb").`);
  }
  if (providerMode !== 'live') {
    liveBlockers.push(`FOGMODE_PROVIDER="${providerMode}" does not select live RailRadar provider (expected "live").`);
  }
  if (!liveOptIn) {
    liveBlockers.push('FOGMODE_ENABLE_LIVE_RAILRADAR is not "true".');
  }
  if (!b4ProofFlag) {
    liveBlockers.push('FOGMODE_B4_PROOF is not "true".');
  }
  if (!railRadarKeyPresent) {
    liveBlockers.push('RAILRADAR_API_KEY is absent or placeholder.');
  }
  if (!telegramBotTokenPresent) {
    liveBlockers.push('TELEGRAM_BOT_TOKEN is absent or placeholder.');
  }
  if (!campaign || campaign.status !== 'OPEN') {
    liveBlockers.push('No OPEN B4 proof campaign exists in DynamoDB.');
  } else {
    if (!b4ProofRunId) {
      liveBlockers.push('FOGMODE_B4_PROOF_RUN_ID is missing.');
    } else if (b4ProofRunId !== campaign.runId) {
      liveBlockers.push('FOGMODE_B4_PROOF_RUN_ID does not match active campaign runId.');
    }
    if (!consistentWithMetadata) {
      liveBlockers.push('Valid matching live-proof-run.json metadata is required.');
    }
    if (campaign.usedAttempts >= campaign.cap || campaign.usedAttempts >= B4_PROOF_MAX_CAP) {
      liveBlockers.push('B4 campaign cumulative attempt cap has been reached.');
    }
  }

  const hasValidOpenCampaign =
    campaign?.status === 'OPEN' &&
    campaign.cap >= 1 &&
    campaign.cap <= B4_PROOF_MAX_CAP &&
    campaign.cycleKey === cycleKey &&
    campaign.usedAttempts < campaign.cap &&
    consistentWithMetadata &&
    b4ProofFlag &&
    b4ProofRunId.length > 0 &&
    b4ProofRunId === campaign.runId;

  const livePrereqsMet =
    infraReady &&
    profile === 'aws-local' &&
    storageMode === 'dynamodb' &&
    providerMode === 'live' &&
    liveOptIn &&
    railRadarKeyPresent &&
    telegramBotTokenPresent &&
    hasValidOpenCampaign &&
    safetyErrors.length === 0;

  const scheduledMonitoringConfigured = lsResult.scheduler.state === 'ENABLED';
  const watchdogHealth = ddbResult.watchdog
    ? evaluateWatchdogHealth(ddbResult.watchdog, {
        nowIso: checkedAtIso,
        queueDepth: lsResult.mainQueue.visibleDepth,
        config: { requireSchedulerTicks: scheduledMonitoringConfigured },
      })
    : undefined;
  const workerActivityVerified = Boolean(
    watchdogHealth &&
      !watchdogHealth.stalled &&
      (watchdogHealth.status === 'healthy_idle' || watchdogHealth.status === 'healthy_active')
  );

  if (scheduledMonitoringConfigured && !livePrereqsMet && liveOptIn) {
    safetyErrors.push(
      'UNSAFE_ACTIVE_SCHEDULER: fog-monitor-1m is ENABLED with live opt-in but B4 live/campaign preconditions are not met'
    );
  }

  if (infraReady && !liveOptIn) {
    warnings.push('Live RailRadar opt-in is currently disabled (FOGMODE_ENABLE_LIVE_RAILRADAR != true).');
  }
  if (infraReady && !railRadarKeyPresent) {
    warnings.push('RAILRADAR_API_KEY is absent or placeholder.');
  }
  if (infraReady && !telegramBotTokenPresent) {
    warnings.push('TELEGRAM_BOT_TOKEN is absent or placeholder.');
  }
  if (infraReady && campaign?.status !== 'OPEN') {
    warnings.push('No OPEN B4 proof campaign yet. Run "npm run proof:begin -- --cap 40 --confirm" before live testing.');
  }
  if (livePrereqsMet && scheduledMonitoringConfigured && !workerActivityVerified) {
    warnings.push(
      `Scheduler fog-monitor-1m is ENABLED, but worker activity is not verified (${watchdogHealth?.status ?? 'no_watchdog_record'}). Not claiming MONITORING_ACTIVE.`
    );
  }

  let readiness: ProofReadinessState = 'OFFLINE_READY';
  if (infraReady && safetyErrors.length === 0) {
    if (livePrereqsMet && scheduledMonitoringConfigured && workerActivityVerified) {
      readiness = 'MONITORING_ACTIVE';
    } else if (livePrereqsMet) {
      readiness = 'LIVE_READY';
    } else {
      readiness = 'INFRASTRUCTURE_READY';
    }
  }

  let exitCode: ProofStatusExitCode = PROOF_STATUS_EXIT_CODES.OK;
  if (safetyErrors.length > 0) {
    exitCode = PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE;
  } else if (missingInfrastructure.length > 0) {
    exitCode = PROOF_STATUS_EXIT_CODES.INFRASTRUCTURE_INCOMPLETE;
  }

  const remainingCampaignAttempts =
    campaign && campaign.status === 'OPEN'
      ? Math.max(0, campaign.cap - campaign.usedAttempts)
      : null;
  const effectiveCampaignAllowance =
    remainingCampaignAttempts !== null && ddbResult.budget
      ? Math.max(0, Math.min(remainingCampaignAttempts, ddbResult.budget.usableRemaining))
      : remainingCampaignAttempts;

  return {
    checkedAtIso,
    readiness,
    exitCode,
    scheduledMonitoringConfigured,
    workerActivityVerified,
    ...(watchdogHealth ? { watchdogHealth } : {}),
    liveBlockers,
    verificationSources: {
      inferredFromEnvironment: [
        'profile',
        'storageMode',
        'providerMode',
        'liveOptIn',
        'b4ProofFlag',
        'b4ProofRunIdSet',
        'railRadarKeyPresent',
        'telegramBotTokenPresent',
      ],
      probedFromInfrastructure: [
        'dynamodb.tableShapeAndTtl',
        'dynamodb.budget',
        'dynamodb.proofCampaign',
        'dynamodb.watchdog',
        'dynamodb.telegramPoller',
        'localstack.scheduler',
        'localstack.mainQueue',
        'localstack.dlq',
        'local.gitignore',
        'local.proofMetadataFile',
      ],
    },
    general: {
      profile,
      storageMode,
      providerMode,
      liveOptIn,
      b4ProofFlag,
      b4ProofRunIdSet: Boolean(b4ProofRunId),
      railRadarKeyPresent,
      telegramBotTokenPresent,
      telegramBotUsername,
      gitignoreProtected: gitignoreCheck.protectedAll,
      missingGitignoreRules: gitignoreCheck.missing,
      metadata: metadataSummary,
    },
    dynamodb: {
      endpoint: safeDdbUrl,
      safeLocalEndpoint: safeDdb,
      tableName,
      reachable: ddbResult.reachable,
      tableExists: ddbResult.tableExists,
      tableStatus: ddbResult.tableStatus,
      primaryKeyValid: ddbResult.primaryKeyValid,
      gsi1Valid: ddbResult.gsi1Valid,
      ttlEnabled: ddbResult.ttlEnabled,
      budget: ddbResult.budget,
      proofCampaign: {
        present: Boolean(campaign),
        record: campaign,
        remainingAttempts: remainingCampaignAttempts,
        effectiveAllowance: effectiveCampaignAllowance,
        consistentWithMetadata,
      },
      watchdog: ddbResult.watchdog,
      telegramPoller: ddbResult.telegramPoller,
      ...(ddbResult.error ? { error: ddbResult.error } : {}),
    },
    localstack: {
      endpoint: safeLsUrl,
      safeLocalEndpoint: safeLs,
      reachable: lsResult.reachable,
      scheduler: lsResult.scheduler,
      mainQueue: lsResult.mainQueue,
      dlq: lsResult.dlq,
      ...(lsResult.error ? { error: lsResult.error } : {}),
    },
    safetyErrors,
    missingInfrastructure,
    warnings,
    remediationCommands: Array.from(remediation),
  };
}
