import { ZodError } from 'zod';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createInMemoryRepos, type RepoBundle } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import {
  JourneyNotFoundError,
  createJourney,
  getJourneyRisk,
} from '../services/journeyService';

export interface ApiGatewayEventLike {
  httpMethod?: string;
  path?: string;
  rawPath?: string;
  pathParameters?: Record<string, string | undefined> | null;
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

function json(statusCode: number, payload: unknown): ApiGatewayResult {
  return {
    statusCode,
    headers: JSON_HEADERS,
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
  allowLocalRecordedFallback?: boolean;
  allowSimulatedFallback?: boolean;
  privateSamplesDir?: string;
}

export function createApiHandler(deps: ApiHandlerDeps) {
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
        return json(200, {
          ok: true,
          profile: process.env.FOGMODE_PROFILE === 'aws-local' ? 'aws-local' : 'demo',
          storageMode: deps.storageMode ?? 'in-memory',
          monitorStalled: false,
          apiBudgetCycleKey: budget.cycleKey,
          apiBudgetUsed: budget.used,
          apiBudgetLimit: budget.limit,
          apiBudgetRemaining: budget.remaining,
        });
      }

      if (method === 'POST' && reqPath === '/journeys') {
        const body = parseBody(event);
        const created = await createJourney(body, deps.repos, {
          nowIso: deps.nowIso?.(),
        });
        return json(201, created);
      }

      const riskMatch = /^\/journeys\/([^/]+)\/risk$/.exec(reqPath);
      if (method === 'GET' && riskMatch) {
        const journeyId = decodeURIComponent(
          event.pathParameters?.id ?? riskMatch[1] ?? ''
        );
        const result = await getJourneyRisk(journeyId, deps.repos, {
          nowIso: deps.nowIso?.(),
          allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
          allowSimulatedFallback: deps.allowSimulatedFallback,
          privateSamplesDir: deps.privateSamplesDir,
        });
        return json(200, result);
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

function buildDefaultRuntimeDeps(): ApiHandlerDeps {
  const storagePref = (process.env.FOGMODE_STORAGE ?? '').trim().toLowerCase();
  const hasEndpoint = Boolean((process.env.DYNAMODB_ENDPOINT ?? '').trim());

  if (storagePref === 'dynamodb' || (storagePref !== 'memory' && hasEndpoint)) {
    const { docClient } = createDynamoClients();
    const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
    return {
      repos: createDynamoRepos(docClient, tableName),
      storageMode: 'dynamodb',
    };
  }

  return {
    repos: createInMemoryRepos(),
    storageMode: 'in-memory',
  };
}

export const apiHandler = createApiHandler(buildDefaultRuntimeDeps());
