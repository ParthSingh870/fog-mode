import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { pathToFileURL } from 'node:url';

const DESIGNATED_QUEUE_NAME = 'fog-monitor';
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', 'localstack-practice']);

export interface ValidatedPurgeConfig {
  endpoint: string;
  queueUrl: string;
  queueName: string;
}

export function validatePurgeConfig(params: {
  argv: string[];
  env: Record<string, string | undefined>;
}): ValidatedPurgeConfig {
  const hasYesFlag = params.argv.includes('--yes');
  if (!hasYesFlag) {
    throw new Error(
      'Refusing to purge: explicit --yes confirmation flag is required (npm run queue:purge -- --yes).'
    );
  }

  const profile = (params.env.FOGMODE_PROFILE ?? '').trim().toLowerCase();
  if (profile !== 'aws-local') {
    throw new Error(
      `Refusing to purge: FOGMODE_PROFILE must be explicitly set to "aws-local" (got "${profile || 'unset'}").`
    );
  }

  const rawEndpoint = (params.env.SQS_ENDPOINT ?? '').trim();
  if (!rawEndpoint) {
    throw new Error(
      'Refusing to purge: explicit local SQS_ENDPOINT is required (e.g. http://127.0.0.1:4566).'
    );
  }

  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(rawEndpoint);
  } catch {
    throw new Error(`Refusing to purge: invalid SQS_ENDPOINT URL "${rawEndpoint}".`);
  }

  if (parsedEndpoint.protocol !== 'http:') {
    throw new Error(`Refusing to purge: SQS_ENDPOINT must use http:, got "${parsedEndpoint.protocol}".`);
  }
  const hostname = parsedEndpoint.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(hostname) || hostname.includes('amazonaws.com')) {
    throw new Error(
      `Refusing to purge: SQS_ENDPOINT hostname "${hostname}" is not an allowed local LocalStack host.`
    );
  }

  const queueName = (params.env.SQS_QUEUE_NAME ?? DESIGNATED_QUEUE_NAME).trim();
  if (queueName !== DESIGNATED_QUEUE_NAME || queueName.toLowerCase().includes('dlq')) {
    throw new Error(
      `Refusing to purge: only the exact "${DESIGNATED_QUEUE_NAME}" queue may be purged (got "${queueName}").`
    );
  }

  const explicitUrl = (params.env.SQS_QUEUE_URL ?? '').trim();
  const baseEndpoint = `${parsedEndpoint.protocol}//${parsedEndpoint.host}`;
  const queueUrl = explicitUrl || `${baseEndpoint}/000000000000/${DESIGNATED_QUEUE_NAME}`;

  let parsedQueueUrl: URL;
  try {
    parsedQueueUrl = new URL(queueUrl);
  } catch {
    throw new Error(`Refusing to purge: invalid queue URL "${queueUrl}".`);
  }
  const urlHost = parsedQueueUrl.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(urlHost) || !parsedQueueUrl.pathname.endsWith(`/${DESIGNATED_QUEUE_NAME}`)) {
    throw new Error(
      `Refusing to purge: queue URL "${queueUrl}" does not target local "/${DESIGNATED_QUEUE_NAME}".`
    );
  }

  return {
    endpoint: baseEndpoint,
    queueUrl,
    queueName: DESIGNATED_QUEUE_NAME,
  };
}

async function main(): Promise<void> {
  const cfg = validatePurgeConfig({
    argv: process.argv.slice(2),
    env: process.env,
  });

  const sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: cfg.endpoint,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  await sqs.send(new PurgeQueueCommand({ QueueUrl: cfg.queueUrl }));
  console.log(
    JSON.stringify({
      purged: true,
      queueName: cfg.queueName,
      queueUrl: cfg.queueUrl,
      endpoint: cfg.endpoint,
    })
  );
}

const entryArg = process.argv[1];
const isEntrypoint =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
