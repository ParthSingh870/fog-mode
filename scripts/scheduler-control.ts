import {
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';

const ALLOWED_LOCALSTACK_HOSTS = new Set(['127.0.0.1', 'localhost', 'localstack', 'localstack-practice']);

function resolveLocalStackEndpoint(): string {
  const endpoint = (
    process.env.SQS_ENDPOINT ??
    process.env.AWS_ENDPOINT_URL ??
    'http://127.0.0.1:4566'
  ).trim();
  const parsed = new URL(endpoint);
  if (!ALLOWED_LOCALSTACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing non-local scheduler endpoint "${parsed.hostname}". scheduler-control targets LocalStack only.`
    );
  }
  return endpoint;
}

async function getQueueDepth(sqs: SQSClient, endpoint: string, queueName: string): Promise<number> {
  const queueUrl = `${endpoint.replace(/\/$/, '')}/000000000000/${queueName}`;
  const attrs = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    })
  );
  return Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0);
}

async function main(): Promise<void> {
  const action = (process.argv[2] ?? 'status').trim().toLowerCase();
  const scheduleName = (process.env.SCHEDULER_NAME ?? 'fog-monitor-1m').trim();
  const region = process.env.AWS_REGION ?? 'us-east-1';
  const endpoint = resolveLocalStackEndpoint();
  const credentials = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  };

  const scheduler = new SchedulerClient({ region, endpoint, credentials });
  const sqs = new SQSClient({ region, endpoint, credentials });

  const current = await scheduler.send(new GetScheduleCommand({ Name: scheduleName }));

  if (action === 'pause' || action === 'resume') {
    const targetState = action === 'pause' ? 'DISABLED' : 'ENABLED';
    if (!current.ScheduleExpression || !current.FlexibleTimeWindow || !current.Target) {
      throw new Error(`Schedule "${scheduleName}" is missing required configuration fields.`);
    }
    await scheduler.send(
      new UpdateScheduleCommand({
        Name: scheduleName,
        ScheduleExpression: current.ScheduleExpression,
        FlexibleTimeWindow: current.FlexibleTimeWindow,
        Target: current.Target,
        Description: current.Description,
        GroupName: current.GroupName,
        State: targetState,
      })
    );
  } else if (action !== 'status') {
    throw new Error(`Unknown action "${action}". Expected status, pause, or resume.`);
  }

  const updated = await scheduler.send(new GetScheduleCommand({ Name: scheduleName }));
  const mainQueueDepth = await getQueueDepth(sqs, endpoint, 'fog-monitor');
  const dlqDepth = await getQueueDepth(sqs, endpoint, 'fog-monitor-dlq');

  console.log(
    JSON.stringify(
      {
        endpoint,
        scheduleName,
        state: updated.State,
        scheduleExpression: updated.ScheduleExpression,
        targetArn: updated.Target?.Arn,
        queues: {
          'fog-monitor': mainQueueDepth,
          'fog-monitor-dlq': dlqDepth,
        },
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Scheduler control failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
