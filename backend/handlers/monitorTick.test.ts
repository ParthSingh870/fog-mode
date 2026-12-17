import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { SimulatedProvider, SnapshotCoordinator } from '../services/snapshotProviders';
import {
  createMonitorTickHandler,
  monitorTickHandler,
  resetDefaultMonitorTickDepsForTests,
} from './monitorTick';

describe('monitorTickHandler & createMonitorTickHandler', () => {
  afterEach(() => {
    resetDefaultMonitorTickDepsForTests();
    delete process.env.DYNAMODB_ENDPOINT;
    delete process.env.FOGMODE_PROFILE;
    delete process.env.FOGMODE_PROVIDER;
  });

  it('processes valid MONITOR_TICK records with injected callback', async () => {
    const seen: string[] = [];
    const handler = createMonitorTickHandler((_payload, id) => {
      seen.push(id);
    });
    const result = await handler({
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
    });

    expect(result.processedIds).toEqual(['msg-1']);
    expect(result.batchItemFailures).toEqual([]);
    expect(seen).toEqual(['msg-1']);
  });

  it('handles mixed valid and malformed records with partial batch failures', async () => {
    const seen: string[] = [];
    const handler = createMonitorTickHandler((_payload, id) => {
      if (id === 'throws-1') {
        throw new Error('simulated failure');
      }
      seen.push(id);
    });

    const result = await handler({
      Records: [
        {
          messageId: 'ok-1',
          receiptHandle: 'rh-ok',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            scheduledAt: '2026-12-17T12:45:00+05:30',
          }),
        },
        {
          messageId: 'bad-1',
          receiptHandle: 'rh-bad',
          body: '{not-valid-json',
        },
        {
          messageId: 'throws-1',
          receiptHandle: 'rh-throws',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            scheduledAt: '2026-12-17T12:46:00+05:30',
          }),
        },
      ],
    });

    expect(seen).toEqual(['ok-1']);
    expect(result.processedIds).toEqual(['ok-1']);
    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: 'bad-1' },
      { itemIdentifier: 'throws-1' },
    ]);
  });

  it('ignores realistic AWS Lambda context as 2nd argument and never treats it as deps (Fix A)', async () => {
    // Pass realistic Lambda Context as 2nd arg with FOGMODE_STORAGE=memory & simulated provider:
    // monitorTickHandler must ignore mockLambdaContext and evaluate valid SQS record cleanly.
    process.env.FOGMODE_PROFILE = 'demo';
    process.env.FOGMODE_STORAGE = 'memory';
    process.env.FOGMODE_PROVIDER = 'simulated';
    delete process.env.DYNAMODB_ENDPOINT;

    const mockLambdaContext = {
      functionName: 'FogModeMonitorTickFunction',
      functionVersion: '$LATEST',
      invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:FogMode',
      awsRequestId: 'req-12345',
      getRemainingTimeInMillis: () => 29000,
    };

    const emptyRes = await monitorTickHandler({ Records: [] }, mockLambdaContext);
    expect(emptyRes.batchItemFailures).toEqual([]);

    const validLambdaRes = await monitorTickHandler(
      {
        Records: [
          {
            messageId: 'sqs-lambda-1',
            receiptHandle: 'rh-lambda-1',
            body: JSON.stringify({
              type: 'MONITOR_TICK',
              scheduledAt: '2026-12-17T12:45:00+05:30',
            }),
          },
        ],
      },
      mockLambdaContext
    );
    expect(validLambdaRes.batchItemFailures).toEqual([]);
    expect(validLambdaRes.processedIds).toEqual(['sqs-lambda-1']);
    delete process.env.FOGMODE_STORAGE;

    // Now test injected MonitorTickDeps with createMonitorTickHandler across duplicate logical ticks
    const repos = createInMemoryRepos();
    const sim = new SimulatedProvider();
    const nowIso = '2026-12-17T12:45:00+05:30';
    sim.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T17:00:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });
    sim.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:40:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });

    const injectedHandler = createMonitorTickHandler({
      repos,
      coordinator: new SnapshotCoordinator(repos.snapshots, sim),
      nowIso: () => nowIso,
    });
    const res = await injectedHandler({
      Records: [
        {
          messageId: 'msg-a',
          receiptHandle: 'rh-a',
          body: JSON.stringify({ type: 'MONITOR_TICK', scheduledAt: '2026-12-17T12:45:00+05:30' }),
        },
        {
          messageId: 'msg-b-dup',
          receiptHandle: 'rh-b',
          body: JSON.stringify({ type: 'MONITOR_TICK', scheduledAt: '2026-12-17T12:45:00+05:30' }),
        },
      ],
    });
    expect(res.batchItemFailures).toEqual([]);
    expect(res.processedIds).toEqual(['msg-a', 'msg-b-dup']);
  });
});
