import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  SchedulerClient,
} from '@aws-sdk/client-scheduler';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TrainSnapshot } from '../../shared/types';
import { createApiHandler } from '../handlers/api';
import { createMonitorTickHandler } from '../handlers/monitorTick';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { createJourney } from '../services/journeyService';
import { ClaimedIntentSink } from '../services/notificationSink';
import { runOutboxOnce } from '../services/outboxService';
import { ScenarioProvider, SnapshotCoordinator } from '../services/snapshotProviders';
import { evaluateWatchdogHealth } from '../services/watchdogHealth';
import { pollSqsOnce } from '../workers/sqsPoller';

const suffix = `${Date.now()}_${randomUUID().slice(0, 6)}`;
const ddbEndpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
const lsEndpoint = process.env.SQS_ENDPOINT ?? 'http://127.0.0.1:4566';
const tempTable = `FogMode_ls_test_${suffix}`;
const mainQueueName = `fog-ls-main-${suffix}`;
const dlqName = `fog-ls-dlq-${suffix}`;
const scheduleName = `fog-ls-sched-${suffix}`;

const mainQueueUrl = `${lsEndpoint.replace(/\/$/, '')}/000000000000/${mainQueueName}`;
const dlqUrl = `${lsEndpoint.replace(/\/$/, '')}/000000000000/${dlqName}`;

const creds = { accessKeyId: 'test', secretAccessKey: 'test' };
const sqs = new SQSClient({ region: 'us-east-1', endpoint: lsEndpoint, credentials: creds });
const scheduler = new SchedulerClient({
  region: 'us-east-1',
  endpoint: lsEndpoint,
  credentials: creds,
});
const { baseClient, docClient } = createDynamoClients({ endpoint: ddbEndpoint });

function makePair(simNow: string, arrA: string, depB: string): Record<string, TrainSnapshot> {
  return {
    '99301#2026-12-17': {
      trainNumber: '99301',
      startDate: '2026-12-17',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: '2026-12-17T16:48:00+05:30',
          arrival: { at: arrA, provenance: 'observed' },
        },
      ],
      sourceUpdatedAt: simNow,
      fetchedAt: simNow,
      label: 'SIMULATED',
      source: 'simulated',
    },
    '99302#2026-12-17': {
      trainNumber: '99302',
      startDate: '2026-12-17',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: '2026-12-17T17:30:00+05:30',
          departure: { at: depB, provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt: simNow,
      fetchedAt: simNow,
      label: 'SIMULATED',
      source: 'simulated',
    },
  };
}

describe(`LocalStack + DynamoDB integration (${suffix})`, () => {
  beforeAll(async () => {
    await ensureFogModeTable(baseClient, tempTable);
    await sqs.send(new CreateQueueCommand({ QueueName: dlqName }));
    const dlqAttrs = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] })
    );
    const dlqArn = dlqAttrs.Attributes?.QueueArn ?? `arn:aws:sqs:us-east-1:000000000000:${dlqName}`;

    await sqs.send(
      new CreateQueueCommand({
        QueueName: mainQueueName,
        Attributes: {
          VisibilityTimeout: '1',
          RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: 3 }),
        },
      })
    );
  });

  afterAll(async () => {
    await Promise.allSettled([
      scheduler.send(new DeleteScheduleCommand({ Name: scheduleName })),
      sqs.send(new DeleteQueueCommand({ QueueUrl: mainQueueUrl })),
      sqs.send(new DeleteQueueCommand({ QueueUrl: dlqUrl })),
      baseClient.send(new DeleteTableCommand({ TableName: tempTable })),
    ]);
  });

  it('proves SQS -> worker -> handler -> DynamoDB automatic transitions, restart, and duplicate tick dedupe', async () => {
    const repos = createDynamoRepos(docClient, tempTable);
    const scenario = new ScenarioProvider([
      {
        simulatedNowIso: '2026-12-17T16:50:00+05:30',
        snapshots: makePair(
          '2026-12-17T16:50:00+05:30',
          '2026-12-17T16:50:00+05:30',
          '2026-12-17T17:53:00+05:30'
        ), // 63m gap - 25m req - 3m buffer = 35m -> SAFE
      },
      {
        simulatedNowIso: '2026-12-17T17:00:00+05:30',
        snapshots: makePair(
          '2026-12-17T17:00:00+05:30',
          '2026-12-17T17:00:00+05:30',
          '2026-12-17T17:44:00+05:30'
        ), // 44m gap - 25m req - 3m buffer = 16m -> WATCH
      },
      {
        simulatedNowIso: '2026-12-17T17:05:00+05:30',
        snapshots: makePair(
          '2026-12-17T17:05:00+05:30',
          '2026-12-17T17:05:00+05:30',
          '2026-12-17T17:39:00+05:30'
        ), // 34m gap - 25m req - 3m buffer = 6m -> AT_RISK
      },
      {
        simulatedNowIso: '2026-12-17T17:10:00+05:30',
        snapshots: makePair(
          '2026-12-17T17:10:00+05:30',
          '2026-12-17T17:10:00+05:30',
          '2026-12-17T17:30:00+05:30'
        ), // 20m gap - 25m req - 3m buffer = -8m -> CRITICAL
      },
    ]);

    const created = await createJourney(
      {
        trainANumber: '99301',
        trainADate: '2026-12-17',
        trainBNumber: '99302',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: scenario.currentSimulatedNowIso() }
    );

    const observedLevels: string[] = [];
    for (let step = 0; step < 4; step++) {
      const simNow = scenario.currentSimulatedNowIso();
      // Worker 1..4 (each step creates a fresh repo instance simulating worker restart!)
      const workerRepos = createDynamoRepos(docClient, tempTable);
      // Ensure journey is due at simulated step without weakening production polling logic
      const j = await workerRepos.journeys.getById(created.journeyId);
      const lease = await workerRepos.journeys.claimLease(
        created.journeyId,
        'test-reset',
        '2026-12-17T18:00:00+05:30',
        '2026-12-17T18:01:00+05:30'
      );
      if (lease && j) {
        await workerRepos.journeys.updateAfterEvaluation(created.journeyId, {
          leaseToken: lease,
          nowIso: '2026-12-17T18:00:10+05:30',
          alertState: j.alertState,
          lastRisk: j.lastRisk ?? {
            level: 'UNKNOWN',
            reasons: [],
            dataLabel: 'SIMULATED',
            evaluatedAt: simNow,
            stale: false,
          },
          nextCheckAt: simNow,
          updatedAt: simNow,
        });
      }

      await sqs.send(
        new SendMessageCommand({
          QueueUrl: mainQueueUrl,
          MessageBody: JSON.stringify({
            type: 'MONITOR_TICK',
            scheduledAt: simNow,
          }),
        })
      );

      const poll = await pollSqsOnce({
        sqs,
        queueUrl: mainQueueUrl,
        waitTimeSeconds: 2,
        handler: createMonitorTickHandler({
            repos: workerRepos,
            coordinator: new SnapshotCoordinator(workerRepos.snapshots, scenario),
            notificationSink: new ClaimedIntentSink(workerRepos.notifications),
            nowIso: () => simNow,
            bypassSnapshotCache: true,
          }),
      });
      expect(poll.processedCount).toBe(1);

      const after = await workerRepos.journeys.getById(created.journeyId);
      observedLevels.push(after!.lastRisk!.level);

      // On WATCH step, simulate duplicate SQS redelivery after worker restart (new messageId, same scheduledAt)
      if (step === 1) {
        const beforeHistory = (await workerRepos.risks.listByJourney(created.journeyId)).length;
        const beforeNotifs = (await workerRepos.notifications.listByJourney(created.journeyId))
          .length;

        const restartedRepos = createDynamoRepos(docClient, tempTable);
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: mainQueueUrl,
            MessageBody: JSON.stringify({
              type: 'MONITOR_TICK',
              scheduledAt: simNow,
            }),
          })
        );
        await pollSqsOnce({
          sqs,
          queueUrl: mainQueueUrl,
          waitTimeSeconds: 2,
          handler: createMonitorTickHandler({
              repos: restartedRepos,
              coordinator: new SnapshotCoordinator(restartedRepos.snapshots, scenario),
              notificationSink: new ClaimedIntentSink(restartedRepos.notifications),
              nowIso: () => simNow,
              bypassSnapshotCache: true,
            }),
        });

        expect((await restartedRepos.risks.listByJourney(created.journeyId)).length).toBe(
          beforeHistory
        );
        expect((await restartedRepos.notifications.listByJourney(created.journeyId)).length).toBe(
          beforeNotifs
        );
      }

      scenario.advance();
    }

    expect(observedLevels).toEqual(['SAFE', 'WATCH', 'AT_RISK', 'CRITICAL']);
    const wdState = await repos.watchdog.getState();
    const wdHealth = evaluateWatchdogHealth(wdState, {
      nowIso: '2026-12-17T17:10:05+05:30',
    });
    expect(wdHealth.stalled).toBe(false);
    expect(wdHealth.status).toBe('healthy_active');
  });

  it('routes poison messages to DLQ after 3 failed receives', async () => {
    const repos = createDynamoRepos(docClient, tempTable);
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: mainQueueUrl,
        MessageBody: '{poison-malformed-json',
      })
    );

    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await pollSqsOnce({
        sqs,
        queueUrl: mainQueueUrl,
        waitTimeSeconds: 2,
        visibilityTimeout: 1,
        handler: createMonitorTickHandler({
            repos,
            coordinator: new SnapshotCoordinator(
              repos.snapshots,
              new ScenarioProvider([{ simulatedNowIso: '2026-12-17T17:00:00+05:30', snapshots: {} }])
            ),
            notificationSink: new ClaimedIntentSink(repos.notifications),
          }),
      });
      expect(res.receivedCount).toBe(1);
      expect(res.failedCount).toBe(1);
      await new Promise((r) => setTimeout(r, 1500));
    }

    // Trigger SQS redrive evaluation on main queue (receive #4 triggers DLQ move for maxReceiveCount=3)
    const afterRedrive = await pollSqsOnce({
      sqs,
      queueUrl: mainQueueUrl,
      waitTimeSeconds: 1,
      visibilityTimeout: 1,
      handler: async () => ({ batchItemFailures: [], processedIds: [] }),
    });
    expect(afterRedrive.receivedCount).toBe(0);

    let dlqBody: string | undefined;
    for (let i = 0; i < 5; i++) {
      const dlqRecv = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: dlqUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 2,
        })
      );
      if (dlqRecv.Messages && dlqRecv.Messages.length > 0) {
        dlqBody = dlqRecv.Messages[0]?.Body;
        break;
      }
    }
    expect(dlqBody).toBe('{poison-malformed-json');
  });

  it('verifies EventBridge Scheduler creates and delivers to SQS in LocalStack', async () => {
    const mainAttrs = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: mainQueueUrl, AttributeNames: ['QueueArn'] })
    );
    const queueArn =
      mainAttrs.Attributes?.QueueArn ?? `arn:aws:sqs:us-east-1:000000000000:${mainQueueName}`;

    await scheduler.send(
      new CreateScheduleCommand({
        Name: scheduleName,
        ScheduleExpression: 'rate(1 minute)',
        FlexibleTimeWindow: { Mode: 'OFF' },
        State: 'ENABLED',
        Target: {
          Arn: queueArn,
          RoleArn: 'arn:aws:iam::000000000000:role/fog-scheduler-role',
          Input: JSON.stringify({
            type: 'MONITOR_TICK',
            tickId: '<aws.scheduler.execution-id>',
            scheduledAt: '<aws.scheduler.scheduled-time>',
          }),
        },
      })
    );

    // Wait up to 70s for the 1-minute LocalStack schedule trigger to hit SQS
    let receivedBody: string | undefined;
    for (let i = 0; i < 35; i++) {
      const msg = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: mainQueueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 2,
        })
      );
      if (msg.Messages && msg.Messages.length > 0) {
        receivedBody = msg.Messages[0]!.Body;
        if (msg.Messages[0]!.ReceiptHandle) {
          await sqs.send(
            new DeleteMessageCommand({
              QueueUrl: mainQueueUrl,
              ReceiptHandle: msg.Messages[0]!.ReceiptHandle,
            })
          );
        }
        break;
      }
    }
    expect(receivedBody).toBeDefined();
    const parsed = JSON.parse(receivedBody!) as { type: string };
    expect(parsed.type).toBe('MONITOR_TICK');

    // Clean up Test 3 schedule before Test 4 so no stray scheduled ticks hit mainQueueUrl
    await scheduler.send(new DeleteScheduleCommand({ Name: scheduleName }));
  });

  it('completes LocalStack SQS -> Policy -> Outbox -> DashboardSink -> Protected API flow cleanly', async () => {
    const repos = createDynamoRepos(docClient, tempTable);
    const simNow = '2026-12-17T16:50:00+05:30';
    const trainA = '99401';
    const trainB = '99402';
    const scenario = new ScenarioProvider([
      {
        simulatedNowIso: simNow,
        snapshots: {
          [`${trainA}#2026-12-17`]: {
            trainNumber: trainA,
            startDate: '2026-12-17',
            calls: [
              {
                stationCode: 'PNBE',
                scheduledArrival: '2026-12-17T16:48:00+05:30',
                arrival: { at: simNow, provenance: 'observed' },
              },
            ],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
          [`${trainB}#2026-12-17`]: {
            trainNumber: trainB,
            startDate: '2026-12-17',
            calls: [
              {
                stationCode: 'PNBE',
                scheduledDeparture: '2026-12-17T17:30:00+05:30',
                departure: { at: '2026-12-17T17:10:00+05:30', provenance: 'predicted' },
              },
            ],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    const created = await createJourney(
      {
        trainANumber: trainA,
        trainADate: '2026-12-17',
        trainBNumber: trainB,
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: simNow }
    );

    await sqs.send(
      new SendMessageCommand({
        QueueUrl: mainQueueUrl,
        MessageBody: JSON.stringify({
          type: 'MONITOR_TICK',
          scheduledAt: simNow,
        }),
      })
    );

    const pollRes = await pollSqsOnce({
      sqs,
      queueUrl: mainQueueUrl,
      waitTimeSeconds: 2,
      handler: createMonitorTickHandler({
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, scenario),
        nowIso: () => simNow,
        flushOutboxAfterCommit: false,
      }),
    });
    expect(pollRes.processedCount).toBe(1);

    const outboxRes = await runOutboxOnce({
      repos,
      nowIso: () => '2026-12-17T11:20:05.000Z',
    });
    expect(outboxRes.sentCount).toBe(1);

    const api = createApiHandler({ repos, nowIso: () => '2026-12-17T16:52:00+05:30' });
    const unauth = await api({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/notifications`,
    });
    expect(unauth.statusCode).toBe(401);

    const notifRes = await api({
      httpMethod: 'GET',
      path: `/journeys/${created.journeyId}/notifications`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(notifRes.statusCode).toBe(200);
    const notifBody = JSON.parse(notifRes.body) as {
      notifications: Array<{ status: string; notificationKey: string }>;
      dashboardNotifications: Array<{ notificationKey: string; externalDeliveryStatus: string }>;
    };
    expect(notifBody.notifications[0]?.status).toBe('SENT');
    expect(notifBody.dashboardNotifications[0]?.externalDeliveryStatus).toBe('NOT_APPLICABLE_PHASE_4A');

    const ackRes = await api({
      httpMethod: 'POST',
      path: `/journeys/${created.journeyId}/acknowledge`,
      headers: { 'x-journey-token': created.token },
      body: JSON.stringify({ notificationKey: notifBody.notifications[0]?.notificationKey }),
    });
    expect(ackRes.statusCode).toBe(200);

    const stopRes = await api({
      httpMethod: 'POST',
      path: `/journeys/${created.journeyId}/stop`,
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(stopRes.statusCode).toBe(200);
    expect(JSON.parse(stopRes.body).status).toBe('STOPPED_BY_USER');
  });
});
