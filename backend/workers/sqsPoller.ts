import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { SqsBatchResponse, SqsEventLike } from '../handlers/monitorTick';

export interface PollOnceOptions {
  sqs: SQSClient;
  queueUrl: string;
  handler: (event: SqsEventLike) => Promise<SqsBatchResponse>;
  maxNumberOfMessages?: number;
  waitTimeSeconds?: number;
  visibilityTimeout?: number;
}

export interface PollOnceResult {
  receivedCount: number;
  processedCount: number;
  failedCount: number;
  processedIds: string[];
}

/**
 * Polls SQS once, forwards received messages as a Lambda-shaped SQSEvent to the handler,
 * and deletes only messages that did not fail in `batchItemFailures`.
 */
export async function pollSqsOnce(options: PollOnceOptions): Promise<PollOnceResult> {
  const response = await options.sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: options.queueUrl,
      MaxNumberOfMessages: options.maxNumberOfMessages ?? 10,
      WaitTimeSeconds: options.waitTimeSeconds ?? 2,
      VisibilityTimeout: options.visibilityTimeout ?? 30,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'SentTimestamp'],
    })
  );

  const messages = response.Messages ?? [];
  if (messages.length === 0) {
    return { receivedCount: 0, processedCount: 0, failedCount: 0, processedIds: [] };
  }

  const event: SqsEventLike = {
    Records: messages.map((msg) => ({
      messageId: msg.MessageId ?? '',
      receiptHandle: msg.ReceiptHandle ?? '',
      body: msg.Body ?? '',
      attributes: msg.Attributes,
    })),
  };

  const result = await options.handler(event);
  const failedSet = new Set(result.batchItemFailures.map((f) => f.itemIdentifier));

  for (const msg of messages) {
    const id = msg.MessageId ?? '';
    if (!failedSet.has(id) && msg.ReceiptHandle) {
      await options.sqs.send(
        new DeleteMessageCommand({
          QueueUrl: options.queueUrl,
          ReceiptHandle: msg.ReceiptHandle,
        })
      );
    }
  }

  return {
    receivedCount: messages.length,
    processedCount: result.processedIds.length,
    failedCount: result.batchItemFailures.length,
    processedIds: result.processedIds,
  };
}
