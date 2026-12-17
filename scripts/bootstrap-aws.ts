import {
  CreateScheduleCommand,
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
  SetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import { DEFAULT_TABLE_NAME, ensureFogModeTable } from '../backend/repositories/bootstrap';
import { createDynamoClients } from '../backend/repositories/dynamoClient';

function isNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: string }).name ?? '';
  return name === 'QueueDoesNotExist' || name === 'ResourceNotFoundException';
}

async function ensureQueue(
  sqs: SQSClient,
  endpoint: string,
  queueName: string,
  attributes: Record<string, string>
): Promise<{ queueUrl: string; queueArn: string; created: boolean }> {
  const manualUrl = `${endpoint.replace(/\/$/, '')}/000000000000/${queueName}`;
  let created = false;
  let queueUrl = manualUrl;

  try {
    const existing = await sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));
    if (existing.QueueUrl) {
      // Rewrite host to 127.0.0.1 endpoint so Windows DNS is never required
      queueUrl = manualUrl;
    }
    await sqs.send(new SetQueueAttributesCommand({ QueueUrl: queueUrl, Attributes: attributes }));
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await sqs.send(new CreateQueueCommand({ QueueName: queueName, Attributes: attributes }));
    created = true;
  }

  const attrsRes = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['QueueArn'],
    })
  );
  const queueArn =
    attrsRes.Attributes?.QueueArn ?? `arn:aws:sqs:us-east-1:000000000000:${queueName}`;

  return { queueUrl, queueArn, created };
}

async function main(): Promise<void> {
  const region = process.env.AWS_REGION ?? 'us-east-1';
  const ddbEndpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
  const tableName = process.env.DYNAMODB_TABLE_NAME ?? DEFAULT_TABLE_NAME;
  const localstackEndpoint = (
    process.env.SQS_ENDPOINT ??
    process.env.AWS_ENDPOINT_URL ??
    'http://127.0.0.1:4566'
  ).trim();

  // 1. Verify DynamoDB Local table (existing dynamodb-practice, never creating a second DB in LocalStack)
  const { baseClient } = createDynamoClients({ endpoint: ddbEndpoint, region });
  const ddbResult = await ensureFogModeTable(baseClient, tableName);

  const awsCreds = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  };

  // 2. SQS DLQ + Main Queue with RedrivePolicy (maxReceiveCount = 3)
  const sqs = new SQSClient({ region, endpoint: localstackEndpoint, credentials: awsCreds });
  const dlq = await ensureQueue(sqs, localstackEndpoint, 'fog-monitor-dlq', {
    MessageRetentionPeriod: '1209600',
  });
  const mainQueue = await ensureQueue(sqs, localstackEndpoint, 'fog-monitor', {
    VisibilityTimeout: '30',
    ReceiveMessageWaitTimeSeconds: '10',
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: dlq.queueArn,
      maxReceiveCount: 3,
    }),
  });

  // 3. EventBridge Scheduler rate(1 minute) -> fog-monitor SQS queue
  const scheduler = new SchedulerClient({
    region,
    endpoint: localstackEndpoint,
    credentials: awsCreds,
  });
  const scheduleName = 'fog-monitor-1m';
  const targetInput = {
    Region: region,
    Arn: mainQueue.queueArn,
    RoleArn: 'arn:aws:iam::000000000000:role/fog-scheduler-role',
    Input: JSON.stringify({
      type: 'MONITOR_TICK',
      tickId: '<aws.scheduler.execution-id>',
      scheduledAt: '<aws.scheduler.scheduled-time>',
    }),
  };

  let scheduleCreated = false;
  try {
    await scheduler.send(new GetScheduleCommand({ Name: scheduleName }));
    await scheduler.send(
      new UpdateScheduleCommand({
        Name: scheduleName,
        ScheduleExpression: 'rate(1 minute)',
        FlexibleTimeWindow: { Mode: 'OFF' },
        State: 'ENABLED',
        Target: targetInput,
      })
    );
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await scheduler.send(
      new CreateScheduleCommand({
        Name: scheduleName,
        ScheduleExpression: 'rate(1 minute)',
        FlexibleTimeWindow: { Mode: 'OFF' },
        State: 'ENABLED',
        Target: targetInput,
      })
    );
    scheduleCreated = true;
  }

  console.log(
    JSON.stringify(
      {
        dynamodb: { endpoint: ddbEndpoint, ...ddbResult },
        dlq: { name: 'fog-monitor-dlq', ...dlq },
        queue: { name: 'fog-monitor', maxReceiveCount: 3, ...mainQueue },
        scheduler: {
          endpoint: localstackEndpoint,
          name: scheduleName,
          rate: 'rate(1 minute)',
          state: 'ENABLED',
          created: scheduleCreated,
        },
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('AWS bootstrap failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
