import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ZodError } from 'zod';
import type { DataLabel } from '../../shared/types';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createInMemoryRepos, type RepoBundle } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import {
  createDefaultAlternativesProviders,
  type AlternativesProvider,
} from '../services/alternativesProviders';
import { getJourneyAlternatives } from '../services/alternativesService';
import {
  JourneyUnauthorizedError,
  authenticateJourneyRequest,
} from '../services/authService';
import {
  InvalidJourneyActionError,
  JourneyNotFoundError,
  acknowledgeJourney,
  createJourney,
  createTelegramBindingLink,
  getJourneyHistory,
  getJourneyRisk,
  getJourneySummary,
  listJourneyNotifications,
  stopJourney,
} from '../services/journeyService';
import {
  isProofModeExplicitlyRequested,
  resolveDefaultProofMetadataPath,
} from '../services/proofCampaign';
import { evaluateWatchdogHealth } from '../services/watchdogHealth';

export interface ApiGatewayEventLike {
  httpMethod?: string;
  path?: string;
  rawPath?: string;
  pathParameters?: Record<string, string | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  headers?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: {
    http?: {
      method?: string;
      path?: string;
    };
  };
}

export interface ApiGatewayResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization,x-journey-token',
};

function json(
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): ApiGatewayResult {
  return {
    statusCode,
    headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS,
    body: JSON.stringify(payload),
  };
}

function getMethod(event: ApiGatewayEventLike): string {
  return (event.httpMethod ?? event.requestContext?.http?.method ?? 'GET').toUpperCase();
}

function getPath(event: ApiGatewayEventLike): string {
  const raw = event.path ?? event.rawPath ?? event.requestContext?.http?.path ?? '/';
  return raw.replace(/\/+$/, '') || '/';
}

function parseBody(event: ApiGatewayEventLike): unknown {
  if (!event.body) return {};
  const text = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SyntaxError('Request body must be valid JSON');
  }
}

export interface ApiHandlerDeps {
  repos: RepoBundle;
  storageMode?: 'in-memory' | 'dynamodb';
  nowIso?: () => string;
  resolveNowIsoForJourney?: (journeyId: string) => string | undefined;
  resolveReposForJourney?: (journeyId: string) => RepoBundle | undefined;
  alternativesProviders?: Partial<Record<DataLabel, AlternativesProvider>>;
  resolveAlternativesProvidersForJourney?: (
    journeyId: string
  ) => Partial<Record<DataLabel, AlternativesProvider>> | undefined;
  allowLocalRecordedFallback?: boolean;
  allowSimulatedFallback?: boolean;
  privateSamplesDir?: string;
  maxAlternativesUpstreamRequests?: number;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  defaultDataMode?: DataLabel;
  strictDataMode?: DataLabel;
  mockTelegramLink?: boolean;
  getQueueDepth?: () => Promise<number | undefined>;
}

export function createApiHandler(deps: ApiHandlerDeps) {
  const isMockTelegramEnabled = (): boolean => {
    const profile = (process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
    if (profile === 'prod') return false;
    if (deps.mockTelegramLink !== undefined) return deps.mockTelegramLink;
    return (process.env.FOGMODE_MOCK_TELEGRAM ?? '').trim().toLowerCase() === 'true';
  };

  const nowIsoForJourney = (journeyId: string): string | undefined =>
    deps.resolveNowIsoForJourney?.(journeyId) ?? deps.nowIso?.();

  const reposForJourney = (journeyId: string): RepoBundle =>
    deps.resolveReposForJourney?.(journeyId) ?? deps.repos;

  return async function handleApiRequest(
    event: ApiGatewayEventLike
  ): Promise<ApiGatewayResult> {
    const method = getMethod(event);
    const reqPath = getPath(event);

    if (method === 'OPTIONS') {
      return json(204, {});
    }

    try {
      if (method === 'GET' && reqPath === '/health') {
        const nowIso = deps.nowIso ? deps.nowIso() : new Date().toISOString();
        const resetDay = Number(process.env.RAILRADAR_RESET_DAY ?? 14);
        const cycleKey = resolveBudgetCycleKey(nowIso, resetDay);
        const budget = await deps.repos.budget.get(cycleKey);
        const watchdogState = await deps.repos.watchdog.getState();
        const queueDepth = deps.getQueueDepth ? await deps.getQueueDepth() : undefined;
        const rawProfile = (process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
        const responseProfile =
          rawProfile === 'aws-local' ? 'aws-local' : rawProfile === 'prod' ? 'prod' : 'demo';

        const watchdog = evaluateWatchdogHealth(watchdogState, {
          nowIso,
          queueDepth,
          config: {
            requireSchedulerTicks: responseProfile === 'aws-local' || responseProfile === 'prod',
          },
        });

        return json(200, {
          ok: !watchdog.stalled,
          profile: responseProfile,
          storageMode: deps.storageMode ?? 'in-memory',
          tickLastProcessedAt: watchdog.lastSuccessfulProcessAt,
          monitorStalled: watchdog.stalled,
          watchdog,
          queueDepth,
          apiBudgetCycleKey: budget.cycleKey,
          providerLimit: budget.providerLimit,
          internalUsed: budget.internalUsed,
          reserveFloor: budget.reserveFloor,
          usableRemaining: budget.usableRemaining,
          lastSyncedAt: budget.lastSyncedAt ?? null,
          budgetIsSynced: budget.isSynced,
          apiBudgetUsed: budget.used,
          apiBudgetLimit: budget.limit,
          apiBudgetRemaining: budget.usableRemaining,
        });
      }

      if (method === 'POST' && reqPath === '/journeys') {
        const body = parseBody(event);
        const created = await createJourney(body, deps.repos, {
          nowIso: deps.nowIso?.(),
          defaultDataMode: deps.defaultDataMode,
          strictDataMode: deps.strictDataMode,
          mockMode: isMockTelegramEnabled(),
          profile: process.env.FOGMODE_PROFILE,
        });
        return json(201, created);
      }

      const summaryMatch = /^\/journeys\/([^/]+)$/.exec(reqPath);
      if (method === 'GET' && summaryMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? summaryMatch[1] ?? ''
        );
        const result = await getJourneySummary(journeyId, reposForJourney(journeyId), {
          nowIso: nowIsoForJourney(journeyId),
          allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
          privateSamplesDir: deps.privateSamplesDir,
          profile: process.env.FOGMODE_PROFILE,
        });
        return json(200, result);
      }

      const historyMatch = /^\/journeys\/([^/]+)\/history$/.exec(reqPath);
      if (method === 'GET' && historyMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? historyMatch[1] ?? ''
        );
        const rawLimit = event.queryStringParameters?.limit;
        let parsedLimit: number | undefined;
        if (rawLimit !== undefined) {
          parsedLimit = Number(rawLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
            throw new InvalidJourneyActionError('limit must be an integer between 1 and 100');
          }
        }
        const result = await getJourneyHistory(journeyId, reposForJourney(journeyId), {
          nowIso: nowIsoForJourney(journeyId),
          limit: parsedLimit,
          cursor: event.queryStringParameters?.cursor,
        });
        return json(200, result);
      }

      const riskMatch = /^\/journeys\/([^/]+)\/risk$/.exec(reqPath);
      if (method === 'GET' && riskMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? riskMatch[1] ?? ''
        );
        const result = await getJourneyRisk(journeyId, reposForJourney(journeyId), {
          nowIso: nowIsoForJourney(journeyId),
          allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
          allowSimulatedFallback: deps.allowSimulatedFallback,
          privateSamplesDir: deps.privateSamplesDir,
          profile: process.env.FOGMODE_PROFILE,
        });
        return json(200, result);
      }

      const alternativesMatch = /^\/journeys\/([^/]+)\/alternatives$/.exec(reqPath);
      if (method === 'GET' && alternativesMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? alternativesMatch[1] ?? ''
        );
        const journey = await authenticateJourneyRequest(
          journeyId,
          event.headers,
          deps.repos,
          (id) => new JourneyNotFoundError(id)
        );
        const profile = process.env.FOGMODE_PROFILE;
        const journeyRepos = reposForJourney(journeyId);
        const providers =
          deps.resolveAlternativesProvidersForJourney?.(journeyId) ??
          deps.alternativesProviders ??
          createDefaultAlternativesProviders({
            profile,
            allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
            privateSamplesDir: deps.privateSamplesDir,
            budgetRepo: journeyRepos.budget,
            proofCampaignRepo: journeyRepos.proofCampaign,
            proofMetadataPath: deps.proofMetadataPath,
            requireProofMetadataFile: deps.requireProofMetadataFile,
          });
        const result = await getJourneyAlternatives(journey, journeyRepos, {
          nowIso: nowIsoForJourney(journeyId),
          profile,
          allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
          allowSimulatedFallback: deps.allowSimulatedFallback,
          privateSamplesDir: deps.privateSamplesDir,
          alternativesProviders: providers,
          ...(deps.maxAlternativesUpstreamRequests !== undefined
            ? { maxUpstreamRequests: deps.maxAlternativesUpstreamRequests }
            : {}),
        });
        return json(200, result, { 'cache-control': 'private, no-store' });
      }

      const ackMatch = /^\/journeys\/([^/]+)\/acknowledge$/.exec(reqPath);
      if (method === 'POST' && ackMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? ackMatch[1] ?? ''
        );
        const journey = await authenticateJourneyRequest(
          journeyId,
          event.headers,
          deps.repos,
          (id) => new JourneyNotFoundError(id)
        );
        const body = parseBody(event);
        const res = await acknowledgeJourney(journey, body, deps.repos, {
          nowIso: nowIsoForJourney(journeyId),
        });
        return json(200, res);
      }

      const stopMatch = /^\/journeys\/([^/]+)\/stop$/.exec(reqPath);
      if (method === 'POST' && stopMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? stopMatch[1] ?? ''
        );
        const journey = await authenticateJourneyRequest(
          journeyId,
          event.headers,
          deps.repos,
          (id) => new JourneyNotFoundError(id)
        );
        const res = await stopJourney(journey, deps.repos, {
          nowIso: nowIsoForJourney(journeyId),
        });
        return json(200, res);
      }

      const notifMatch = /^\/journeys\/([^/]+)\/notifications$/.exec(reqPath);
      if (method === 'GET' && notifMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? notifMatch[1] ?? ''
        );
        const journey = await authenticateJourneyRequest(
          journeyId,
          event.headers,
          deps.repos,
          (id) => new JourneyNotFoundError(id)
        );
        const rawLimit = event.queryStringParameters?.limit;
        const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
        const cursor = event.queryStringParameters?.cursor;
        const res = await listJourneyNotifications(journey, deps.repos, {
          limit: parsedLimit,
          cursor,
        });
        return json(200, res);
      }

      const tgLinkMatch = /^\/journeys\/([^/]+)\/telegram\/link$/.exec(reqPath);
      if (method === 'POST' && tgLinkMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? tgLinkMatch[1] ?? ''
        );
        const journey = await authenticateJourneyRequest(
          journeyId,
          event.headers,
          deps.repos,
          (id) => new JourneyNotFoundError(id)
        );
        const res = await createTelegramBindingLink(journey, deps.repos, {
          nowIso: nowIsoForJourney(journeyId),
          mockMode: isMockTelegramEnabled(),
          profile: process.env.FOGMODE_PROFILE,
        });
        return json(200, res);
      }

      return json(404, {
        error: {
          code: 'ROUTE_NOT_FOUND',
          message: `No handler for ${method} ${reqPath}`,
        },
      });
    } catch (err) {
      if (err instanceof SyntaxError) {
        return json(400, {
          error: {
            code: 'INVALID_JSON',
            message: err.message,
          },
        });
      }
      if (err instanceof ZodError) {
        return json(400, {
          error: {
            code: 'VALIDATION_ERROR',
            message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          },
        });
      }
      if (err instanceof InvalidJourneyActionError) {
        return json(400, {
          error: {
            code: 'INVALID_ACTION',
            message: err.message,
          },
        });
      }
      if (err instanceof JourneyUnauthorizedError) {
        return json(401, {
          error: {
            code: 'UNAUTHORIZED',
            message: err.message,
          },
        });
      }
      if (err instanceof JourneyNotFoundError) {
        return json(404, {
          error: {
            code: 'NOT_FOUND',
            message: err.message,
          },
        });
      }
      return json(500, {
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected server error',
        },
      });
    }
  };
}

async function probeSqsQueueDepth(): Promise<number | undefined> {
  const queueUrl = (process.env.SQS_QUEUE_URL ?? '').trim();
  const sqsEndpoint = (process.env.SQS_ENDPOINT ?? '').trim();
  if (!queueUrl) return undefined;
  try {
    const sqs = new SQSClient({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: sqsEndpoint || undefined,
      credentials: sqsEndpoint
        ? {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
          }
        : undefined,
    });
    const res = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages'],
      })
    );
    const raw = res.Attributes?.ApproximateNumberOfMessages;
    return raw !== undefined ? Number(raw) : undefined;
  } catch {
    return undefined;
  }
}

function buildDefaultRuntimeDeps(): ApiHandlerDeps {
  const storagePref = (process.env.FOGMODE_STORAGE ?? '').trim().toLowerCase();
  const hasEndpoint = Boolean((process.env.DYNAMODB_ENDPOINT ?? '').trim());
  const isProd = (process.env.FOGMODE_PROFILE ?? '').trim().toLowerCase() === 'prod';

  if (storagePref === 'dynamodb' || isProd || (storagePref !== 'memory' && hasEndpoint)) {
    const { docClient } = createDynamoClients();
    const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
    const useLocalMetadata = !process.env.AWS_LAMBDA_FUNCTION_NAME;
    return {
      repos: createDynamoRepos(docClient, tableName),
      storageMode: 'dynamodb',
      proofMetadataPath: useLocalMetadata ? resolveDefaultProofMetadataPath() : null,
      requireProofMetadataFile: useLocalMetadata && isProofModeExplicitlyRequested(),
      getQueueDepth: probeSqsQueueDepth,
    };
  }

  return {
    repos: createInMemoryRepos(),
    storageMode: 'in-memory',
  };
}

let cachedDefaultApiHandler: ReturnType<typeof createApiHandler> | undefined;

export function resetDefaultApiHandlerForTests(): void {
  cachedDefaultApiHandler = undefined;
}

export async function apiHandler(
  event: ApiGatewayEventLike,
  _context?: unknown
): Promise<ApiGatewayResult> {
  if (!cachedDefaultApiHandler) {
    cachedDefaultApiHandler = createApiHandler(buildDefaultRuntimeDeps());
  }
  return cachedDefaultApiHandler(event);
}
