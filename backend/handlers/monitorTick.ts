import { z } from 'zod';

export interface SqsRecordLike {
  messageId: string;
  receiptHandle: string;
  body: string;
  attributes?: Record<string, string>;
}

export interface SqsEventLike {
  Records: SqsRecordLike[];
}

export interface SqsBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
  processedIds: string[];
}

export const MonitorTickPayloadSchema = z.object({
  type: z.literal('MONITOR_TICK'),
  triggeredAt: z.string().trim().min(1),
  journeyId: z.string().trim().optional(),
});

export type MonitorTickPayload = z.infer<typeof MonitorTickPayloadSchema>;

/**
 * Lambda-compatible SQS entrypoint for monitor ticks.
 * Phase 0 validates the tick payload and records processed message IDs;
 * Phase 3 wires DynamoDB due-journey queries, leases, and risk evaluation.
 */
export async function monitorTickHandler(
  event: SqsEventLike,
  onTick?: (payload: MonitorTickPayload, messageId: string) => Promise<void> | void
): Promise<SqsBatchResponse> {
  const batchItemFailures: Array<{ itemIdentifier: string }> = [];
  const processedIds: string[] = [];

  for (const record of event.Records) {
    try {
      const parsed = MonitorTickPayloadSchema.parse(JSON.parse(record.body));
      if (onTick) {
        await onTick(parsed, record.messageId);
      }
      processedIds.push(record.messageId);
    } catch {
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures, processedIds };
}
