import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const ALLOWED_LOCAL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  'dynamodb-practice',
  'dynamodb-local',
  'fogmode-dynamodb',
  'localstack',
  'localstack-practice',
  'host.docker.internal',
]);

export interface DynamoClientOptions {
  endpoint?: string;
  region?: string;
  profile?: string;
  allowAwsCloud?: boolean;
}

export interface ResolvedDynamoRuntimeConfig {
  mode: 'local' | 'aws-prod';
  region: string;
  endpoint?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
  };
}

/**
 * Validates that local development never silently falls back to real AWS cloud DynamoDB.
 */
export function resolveSafeLocalDynamoEndpoint(explicitEndpoint?: string): string {
  const endpoint = (explicitEndpoint ?? process.env.DYNAMODB_ENDPOINT ?? '').trim();
  if (!endpoint) {
    throw new Error(
      'DYNAMODB_ENDPOINT is required for DynamoDB Local mode and cannot fall back to real AWS.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid DYNAMODB_ENDPOINT URL: "${endpoint}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported DYNAMODB_ENDPOINT protocol: "${parsed.protocol}"`);
  }

  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local DynamoDB endpoint host "${parsed.hostname}" during local development.`
    );
  }

  return endpoint;
}

/**
 * Resolves DynamoDB client configuration cleanly between local development (fail-closed local endpoint
 * + deterministic local credential namespace) and explicit production AWS mode (IAM role credentials
 * + default AWS endpoint resolution unless an https custom endpoint is explicitly configured).
 */
export function resolveDynamoRuntimeConfig(
  options: DynamoClientOptions = {}
): ResolvedDynamoRuntimeConfig {
  const profile = (options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const region = (options.region ?? process.env.AWS_REGION ?? 'us-east-1').trim() || 'us-east-1';
  const allowAwsCloud = options.allowAwsCloud ?? process.env.ALLOW_AWS_CLOUD === 'true';

  if (profile === 'prod') {
    if (!allowAwsCloud) {
      throw new Error(
        'Production DynamoDB initialization requires explicit ALLOW_AWS_CLOUD=true authorization.'
      );
    }

    if (
      process.env.DYNAMODB_LOCAL_ACCESS_KEY_ID ||
      process.env.DYNAMODB_LOCAL_SECRET_ACCESS_KEY ||
      process.env.AWS_ACCESS_KEY_ID === 'local' ||
      process.env.AWS_SECRET_ACCESS_KEY === 'local'
    ) {
      throw new Error(
        'Refusing local dummy DynamoDB credentials in production mode; use IAM role credentials.'
      );
    }

    const explicitProdEndpoint = (options.endpoint ?? process.env.DYNAMODB_ENDPOINT ?? '').trim();
    if (explicitProdEndpoint) {
      let parsed: URL;
      try {
        parsed = new URL(explicitProdEndpoint);
      } catch {
        throw new Error('Invalid production DYNAMODB_ENDPOINT URL.');
      }
      if (parsed.protocol !== 'https:' || ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
        throw new Error(
          `Refusing unsafe or local DYNAMODB_ENDPOINT host "${parsed.hostname}" in production mode.`
        );
      }
    }

    return {
      mode: 'aws-prod',
      region,
      endpoint: explicitProdEndpoint || undefined,
      credentials: undefined,
    };
  }

  const endpoint = resolveSafeLocalDynamoEndpoint(options.endpoint);
  // Keep a single consistent credential namespace for DynamoDB Local (when -sharedDb is off)
  // so host scripts and SAM Lambda containers see the same tables regardless of SAM's AWS_ACCESS_KEY_ID.
  const accessKeyId = (process.env.DYNAMODB_LOCAL_ACCESS_KEY_ID ?? '').trim() || 'local';
  const secretAccessKey = (process.env.DYNAMODB_LOCAL_SECRET_ACCESS_KEY ?? '').trim() || 'local';

  return {
    mode: 'local',
    region,
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  };
}

export function createDynamoClients(options: DynamoClientOptions = {}): {
  baseClient: DynamoDBClient;
  docClient: DynamoDBDocumentClient;
  endpoint: string;
} {
  const resolved = resolveDynamoRuntimeConfig(options);

  const baseClient = new DynamoDBClient({
    region: resolved.region,
    endpoint: resolved.endpoint,
    credentials: resolved.credentials,
  });

  const docClient = DynamoDBDocumentClient.from(baseClient, {
    marshallOptions: {
      removeUndefinedValues: true,
    },
  });

  return { baseClient, docClient, endpoint: resolved.endpoint ?? 'aws-default' };
}
