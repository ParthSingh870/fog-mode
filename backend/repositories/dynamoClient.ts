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

  const allowAwsCloud = process.env.ALLOW_AWS_CLOUD === 'true';
  if (!allowAwsCloud && !ALLOWED_LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing non-local DynamoDB endpoint "${parsed.hostname}" without ALLOW_AWS_CLOUD=true.`
    );
  }

  return endpoint;
}

export function createDynamoClients(options: DynamoClientOptions = {}): {
  baseClient: DynamoDBClient;
  docClient: DynamoDBDocumentClient;
  endpoint: string;
} {
  const endpoint = resolveSafeLocalDynamoEndpoint(options.endpoint);
  const allowAwsCloud = process.env.ALLOW_AWS_CLOUD === 'true';
  const baseClient = new DynamoDBClient({
    region: options.region ?? process.env.AWS_REGION ?? 'us-east-1',
    endpoint,
    // Keep a single consistent credential namespace for DynamoDB Local (when -sharedDb is off)
    // so host scripts and SAM Lambda containers see the same tables regardless of SAM's AWS_ACCESS_KEY_ID.
    credentials: allowAwsCloud
      ? undefined
      : {
          accessKeyId: process.env.DYNAMODB_LOCAL_ACCESS_KEY_ID ?? 'local',
          secretAccessKey: process.env.DYNAMODB_LOCAL_SECRET_ACCESS_KEY ?? 'local',
        },
  });

  const docClient = DynamoDBDocumentClient.from(baseClient, {
    marshallOptions: {
      removeUndefinedValues: true,
    },
  });

  return { baseClient, docClient, endpoint };
}
