import { describe, expect, it } from 'vitest';
import { monitorTickHandler } from './monitorTick';

describe('monitorTickHandler', () => {
  it('processes valid MONITOR_TICK records and returns no failures', async () => {
    const seen: string[] = [];
    const result = await monitorTickHandler(
      {
        Records: [
          {
            messageId: 'msg-1',
            receiptHandle: 'rh-1',
            body: JSON.stringify({
              type: 'MONITOR_TICK',
              triggeredAt: '2026-12-17T12:45:00+05:30',
            }),
          },
        ],
      },
      (_payload, id) => {
        seen.push(id);
      }
    );

    expect(result.processedIds).toEqual(['msg-1']);
    expect(result.batchItemFailures).toEqual([]);
    expect(seen).toEqual(['msg-1']);
  });

  it('reports malformed records in batchItemFailures for SQS retry/DLQ', async () => {
    const result = await monitorTickHandler({
      Records: [
        {
          messageId: 'bad-1',
          receiptHandle: 'rh-bad',
          body: '{not-valid-json',
        },
      ],
    });

    expect(result.processedIds).toEqual([]);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'bad-1' }]);
  });
});
