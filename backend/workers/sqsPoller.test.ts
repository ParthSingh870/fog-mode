import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { describe, expect, it, vi } from 'vitest';
import { createMonitorTickHandler } from '../handlers/monitorTick';
import { pollSqsOnce } from './sqsPoller';

function createMockSqs(messages: Array<{ MessageId: string; ReceiptHandle: string; Body: string }>) {
  const deletedReceipts: string[] = [];
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof ReceiveMessageCommand) {
      return { Messages: messages };
    }
    if (command instanceof DeleteMessageCommand) {
      if (command.input.ReceiptHandle) {
        deletedReceipts.push(command.input.ReceiptHandle);
      }
      return {};
    }
    throw new Error('Unexpected SQS command');
  });

  return {
    sqs: { send } as unknown as SQSClient,
    deletedReceipts,
  };
}

describe('pollSqsOnce deletion & retry semantics', () => {
  it('deletes a message only after the handler processes it successfully', async () => {
    const { sqs, deletedReceipts } = createMockSqs([
      {
        MessageId: 'msg-ok',
        ReceiptHandle: 'rh-ok',
        Body: JSON.stringify({
          type: 'MONITOR_TICK',
          triggeredAt: '2026-12-17T12:45:00+05:30',
        }),
      },
    ]);

    const result = await pollSqsOnce({
      sqs,
      queueUrl: 'http://127.0.0.1:4566/000000000000/test-queue',
      handler: createMonitorTickHandler(() => {}),
    });

    expect(result).toEqual({
      receivedCount: 1,
      processedCount: 1,
      failedCount: 0,
      processedIds: ['msg-ok'],
    });
    expect(deletedReceipts).toEqual(['rh-ok']);
  });

  it('does not delete failed messages so SQS can redeliver them for retry', async () => {
    const { sqs, deletedReceipts } = createMockSqs([
      {
        MessageId: 'msg-good',
        ReceiptHandle: 'rh-good',
        Body: JSON.stringify({
          type: 'MONITOR_TICK',
          triggeredAt: '2026-12-17T12:45:00+05:30',
        }),
      },
      {
        MessageId: 'msg-bad',
        ReceiptHandle: 'rh-bad',
        Body: '{invalid-json',
      },
    ]);

    const result = await pollSqsOnce({
      sqs,
      queueUrl: 'http://127.0.0.1:4566/000000000000/test-queue',
      handler: createMonitorTickHandler(() => {}),
    });

    expect(result).toEqual({
      receivedCount: 2,
      processedCount: 1,
      failedCount: 1,
      processedIds: ['msg-good'],
    });
    expect(deletedReceipts).toEqual(['rh-good']);
    expect(deletedReceipts).not.toContain('rh-bad');
  });

  it('deletes nothing if the handler throws before returning', async () => {
    const { sqs, deletedReceipts } = createMockSqs([
      {
        MessageId: 'msg-1',
        ReceiptHandle: 'rh-1',
        Body: JSON.stringify({
          type: 'MONITOR_TICK',
          triggeredAt: '2026-12-17T12:45:00+05:30',
        }),
      },
    ]);

    await expect(
      pollSqsOnce({
        sqs,
        queueUrl: 'http://127.0.0.1:4566/000000000000/test-queue',
        handler: async () => {
          throw new Error('downstream failure');
        },
      })
    ).rejects.toThrow(/downstream failure/);

    expect(deletedReceipts).toEqual([]);
  });
});
