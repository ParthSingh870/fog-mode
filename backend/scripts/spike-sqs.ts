import {
  CreateQueueCommand,
  DeleteQueueCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { createMonitorTickHandler, type MonitorTickPayload } from '../handlers/monitorTick';
import { pollSqsOnce } from '../workers/sqsPoller';

async function run(): Promise<void> {
  const endpoint = process.env.SQS_ENDPOINT ?? 'http://127.0.0.1:4566';
  const sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  const queueName = `fog-phase0-spike-${Date.now()}`;
  // Build QueueUrl with 127.0.0.1 directly so Windows DNS for *.localhost.localstack.cloud is unnecessary.
  const queueUrl = `${endpoint.replace(/\/$/, '')}/000000000000/${queueName}`;

  await sqs.send(new CreateQueueCommand({ QueueName: queueName }));
  console.log(`Created temporary queue: ${queueName}`);

  try {
    const payload: MonitorTickPayload = {
      type: 'MONITOR_TICK',
      triggeredAt: new Date().toISOString(),
    };
    const sent = await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(payload),
      })
    );

    const handledPayloads: Array<{ messageId: string; type: string }> = [];
    const tickHandler = createMonitorTickHandler((tick, messageId) => {
      handledPayloads.push({ messageId, type: tick.type });
    });
    const pollResult = await pollSqsOnce({
      sqs,
      queueUrl,
      handler: tickHandler,
    });

    console.log(
      JSON.stringify({
        sentMessageId: sent.MessageId,
        receivedCount: pollResult.receivedCount,
        processedCount: pollResult.processedCount,
        failedCount: pollResult.failedCount,
        matchedMessageId: handledPayloads[0]?.messageId === sent.MessageId,
        handledType: handledPayloads[0]?.type,
      })
    );

    if (pollResult.processedCount !== 1 || handledPayloads[0]?.messageId !== sent.MessageId) {
      throw new Error('SQS poller-to-handler spike failed to process the expected message.');
    }
  } finally {
    await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
    console.log(`Cleaned up temporary queue: ${queueName}`);
  }
}

run().catch((err) => {
  console.error('SQS spike failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
