import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  ListTablesCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  GetScheduleCommand,
  ListSchedulesCommand,
} from '@aws-sdk/client-scheduler';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAwsProofArgs } from '../../scripts/aws-proof';
import { createInMemoryRepos, type RepoBundle } from '../repositories/inMemoryRepo';
import {
  buildIsolatedResourceNames,
  formatAwsProofHumanReport,
  redactProofMessage,
  runAwsProof,
  validateSafeLocalQueueUrl,
  validateSafeLocalStackEndpoint,
  type AwsProofDeps,
} from './awsProof';

interface MockInfraState {
  tables: Map<string, { ttlEnabled: boolean }>;
  queues: Map<
    string,
    {
      url: string;
      arn: string;
      attrs: Record<string, string>;
      messages: Array<{ id: string; body: string; receipt: string; sentMs: string }>;
    }
  >;
  schedules: Map<string, { targetArn: string; input: string; state: string }>;
  deletedLog: string[];
  deletedQueueUrls: string[];
  msgCounter: number;
}

function makeMockInfraDeps(
  overrides: {
    nowDate?: Date;
    ensureTableFn?: AwsProofDeps['ensureTableFn'];
    failOn?: {
      listTables?: Error;
      listQueues?: Error;
      preExistingTable?: boolean;
      createTableErr?: Error;
      badSchema?: boolean;
      missingGsi?: boolean;
      updateTtlErr?: Error;
      describeTableAfterDeleteErr?: Error;
      deleteTableErr?: Error;
      preExistingDlq?: boolean;
      preExistingMainQueue?: boolean;
      createDlqErr?: Error;
      getDlqAttrsErr?: Error;
      createMainQueue?: Error;
      dlqReturnedUrl?: string;
      mainReturnedUrl?: string;
      deleteQueueErr?: Error;
      getQueueUrlAfterDeleteErr?: Error;
      wrongScheduleTargetArn?: string;
      neverDeliverSchedule?: boolean;
      corruptDeliveredSource?: boolean;
      scheduleStillPresentOnDeletesRemaining?: number;
      scheduleVerifyFailRemaining?: number;
      commitTickErr?: Error;
      saveDashErr?: Error;
      breakProtectedApiAuth?: boolean;
      dupMutateBody?: Partial<{ type: string; source: string; tickId: string; scheduledAt: string }>;
      dupConsumeWrongMessageId?: boolean;
      dupJourneyNotDue?: boolean;
      dupHandlerErr?: Error;
      dupCorruptStageETickMarker?: boolean;
      duplicateCreatesExtraHistory?: boolean;
    };
    onPollTriggerAbort?: AbortController;
  } = {}
): { deps: AwsProofDeps; state: MockInfraState; repos: RepoBundle } {
  let nowMs = (overrides.nowDate ?? new Date('2026-12-19T00:00:00+05:30')).getTime();
  const baseRepos = createInMemoryRepos();
  const failOn = overrides.failOn ?? {};

  if (failOn.commitTickErr) {
    baseRepos.journeys.commitTickEvaluation = async () => {
      throw failOn.commitTickErr;
    };
  }
  if (failOn.saveDashErr) {
    baseRepos.notifications.saveDashboardNotification = async () => {
      throw failOn.saveDashErr;
    };
  }

  let duplicatePhaseEntered = false;
  if (failOn.dupCorruptStageETickMarker) {
    const origCommit = baseRepos.journeys.commitTickEvaluation.bind(baseRepos.journeys);
    baseRepos.journeys.commitTickEvaluation = async (input) => {
      return origCommit({
        ...input,
        tickId: 'tick_corrupted_stage_e',
        updates: { ...input.updates, lastProcessedTickId: 'tick_corrupted_stage_e' },
      });
    };
  }

  if (failOn.dupJourneyNotDue || failOn.dupHandlerErr) {
    const origListDue = baseRepos.journeys.listDuePage.bind(baseRepos.journeys);
    baseRepos.journeys.listDuePage = async (nowIso, limit, cursor) => {
      if (duplicatePhaseEntered) {
        if (failOn.dupHandlerErr) throw failOn.dupHandlerErr;
        return { items: [], cursor: undefined };
      }
      return origListDue(nowIso, limit, cursor);
    };
  }

  const origListByJourney = baseRepos.risks.listByJourney.bind(baseRepos.risks);
  if (failOn.duplicateCreatesExtraHistory) {
    let calls = 0;
    baseRepos.risks.listByJourney = async (journeyId) => {
      calls += 1;
      const list = await origListByJourney(journeyId);
      if (calls >= 3 && list.length === 1) {
        return [...list, { ...list[0]!, tickId: 'unexpected_dup_tick' }];
      }
      return list;
    };
  }

  const repos: RepoBundle = baseRepos;

  const state: MockInfraState = {
    tables: new Map([['FogMode', { ttlEnabled: true }]]), // Pre-existing app table that MUST never be touched
    queues: new Map([
      [
        'fog-monitor',
        {
          url: 'http://127.0.0.1:4566/000000000000/fog-monitor',
          arn: 'arn:aws:sqs:us-east-1:000000000000:fog-monitor',
          attrs: {},
          messages: [{ id: 'existing_1', body: '{}', receipt: 'r_pre', sentMs: '1000' }],
        },
      ],
      [
        'fog-monitor-dlq',
        {
          url: 'http://127.0.0.1:4566/000000000000/fog-monitor-dlq',
          arn: 'arn:aws:sqs:us-east-1:000000000000:fog-monitor-dlq',
          attrs: {},
          messages: [],
        },
      ],
    ]),
    schedules: new Map([
      ['fog-monitor-1m', { targetArn: 'arn:aws:sqs:us-east-1:000000000000:fog-monitor', input: '{}', state: 'DISABLED' }],
    ]),
    deletedLog: [],
    deletedQueueUrls: [],
    msgCounter: 0,
  };

  let deleteTableAttempted = false;
  const deletedQueuesAttempted = new Set<string>();

  const baseClient = {
    async send(cmd: unknown) {
      if (cmd instanceof ListTablesCommand) {
        if (failOn.listTables) throw failOn.listTables;
        return { TableNames: Array.from(state.tables.keys()) };
      }
      if (cmd instanceof CreateTableCommand) {
        if (failOn.createTableErr) throw failOn.createTableErr;
        const tName = (cmd.input as { TableName: string }).TableName;
        state.tables.set(tName, { ttlEnabled: false });
        return { TableDescription: { TableName: tName, TableStatus: 'ACTIVE' } };
      }
      if (cmd instanceof DescribeTableCommand) {
        const tName = (cmd.input as { TableName: string }).TableName;
        if (deleteTableAttempted && tName.startsWith('FogMode_proof_') && failOn.describeTableAfterDeleteErr) {
          throw failOn.describeTableAfterDeleteErr;
        }
        if (failOn.preExistingTable && tName.startsWith('FogMode_proof_')) {
          return { Table: { TableName: tName, TableStatus: 'ACTIVE' } };
        }
        if (!state.tables.has(tName)) {
          const err = new Error(`Table ${tName} not found`);
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        return {
          Table: {
            TableName: tName,
            TableStatus: 'ACTIVE',
            KeySchema: failOn.badSchema
              ? [{ AttributeName: 'ID', KeyType: 'HASH' }]
              : [
                  { AttributeName: 'PK', KeyType: 'HASH' },
                  { AttributeName: 'SK', KeyType: 'RANGE' },
                ],
            GlobalSecondaryIndexes: failOn.missingGsi
              ? []
              : [
                  {
                    IndexName: 'GSI1',
                    KeySchema: [
                      { AttributeName: 'gsi1pk', KeyType: 'HASH' },
                      { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
                    ],
                  },
                ],
          },
        };
      }
      if (cmd instanceof DescribeTimeToLiveCommand) {
        const tName = (cmd.input as { TableName: string }).TableName;
        const tbl = state.tables.get(tName);
        if (tbl?.ttlEnabled) {
          return { TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED', AttributeName: 'ttl' } };
        }
        return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
      }
      if (cmd instanceof UpdateTimeToLiveCommand) {
        if (failOn.updateTtlErr) throw failOn.updateTtlErr;
        const tName = (cmd.input as { TableName: string }).TableName;
        const tbl = state.tables.get(tName);
        if (tbl) tbl.ttlEnabled = true;
        return { TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' } };
      }
      if (cmd instanceof DeleteTableCommand) {
        deleteTableAttempted = true;
        if (failOn.deleteTableErr) throw failOn.deleteTableErr;
        const tName = (cmd.input as { TableName: string }).TableName;
        state.tables.delete(tName);
        state.deletedLog.push(`table:${tName}`);
        return {};
      }
      throw new Error(`Unexpected DDB command: ${String((cmd as { constructor?: { name?: string } }).constructor?.name)}`);
    },
  };

  let lastSentDupId: string | undefined;
  const sqsClient = {
    async send(cmd: unknown) {
      if (cmd instanceof ListQueuesCommand) {
        if (failOn.listQueues) throw failOn.listQueues;
        return { QueueUrls: Array.from(state.queues.values()).map((q) => q.url) };
      }
      if (cmd instanceof GetQueueUrlCommand) {
        const qName = (cmd.input as { QueueName: string }).QueueName;
        if (deletedQueuesAttempted.has(qName) && failOn.getQueueUrlAfterDeleteErr) {
          throw failOn.getQueueUrlAfterDeleteErr;
        }
        if (
          (failOn.preExistingDlq && qName.includes('-dlq-')) ||
          (failOn.preExistingMainQueue && qName.startsWith('fog-monitor-proof-') && !qName.includes('-dlq-'))
        ) {
          return { QueueUrl: `http://127.0.0.1:4566/000000000000/${qName}` };
        }
        const found = state.queues.get(qName);
        if (!found) {
          const err = new Error('QueueDoesNotExist');
          err.name = 'QueueDoesNotExist';
          throw err;
        }
        return { QueueUrl: found.url };
      }
      if (cmd instanceof CreateQueueCommand) {
        const input = cmd.input as { QueueName: string; Attributes?: Record<string, string> };
        const isDlq = input.QueueName.includes('-dlq-');
        if (isDlq && failOn.createDlqErr) {
          throw failOn.createDlqErr;
        }
        if (!isDlq && failOn.createMainQueue) {
          throw failOn.createMainQueue;
        }
        const actualUrl = `http://127.0.0.1:4566/000000000000/${input.QueueName}`;
        const arn = `arn:aws:sqs:us-east-1:000000000000:${input.QueueName}`;
        state.queues.set(input.QueueName, {
          url: actualUrl,
          arn,
          attrs: input.Attributes ?? {},
          messages: [],
        });
        const returnedUrl = isDlq
          ? failOn.dlqReturnedUrl !== undefined
            ? failOn.dlqReturnedUrl
            : actualUrl
          : failOn.mainReturnedUrl !== undefined
            ? failOn.mainReturnedUrl
            : actualUrl;
        return { QueueUrl: returnedUrl };
      }
      if (cmd instanceof GetQueueAttributesCommand) {
        const qUrl = (cmd.input as { QueueUrl: string }).QueueUrl;
        const qName = qUrl.split('/').pop()!;
        if (qName.includes('-dlq-') && failOn.getDlqAttrsErr) {
          throw failOn.getDlqAttrsErr;
        }
        const q = state.queues.get(qName);
        if (!q) {
          const err = new Error('QueueDoesNotExist');
          err.name = 'QueueDoesNotExist';
          throw err;
        }
        return {
          Attributes: {
            QueueArn: q.arn,
            RedrivePolicy: q.attrs.RedrivePolicy ?? '',
            ApproximateNumberOfMessages: String(q.messages.length),
          },
        };
      }
      if (cmd instanceof SendMessageCommand) {
        const input = cmd.input as { QueueUrl: string; MessageBody: string };
        const qName = input.QueueUrl.split('/').pop()!;
        const q = state.queues.get(qName)!;
        state.msgCounter += 1;
        duplicatePhaseEntered = true;
        let finalBody = input.MessageBody;
        if (failOn.dupMutateBody) {
          const parsed = JSON.parse(input.MessageBody) as Record<string, unknown>;
          finalBody = JSON.stringify({ ...parsed, ...failOn.dupMutateBody });
        }
        const id = `msg_${state.msgCounter}`;
        lastSentDupId = id;
        q.messages.push({
          id: failOn.dupConsumeWrongMessageId ? 'unrelated_msg_999' : id,
          body: finalBody,
          receipt: `rcpt_${state.msgCounter}`,
          sentMs: String(nowMs),
        });
        return { MessageId: lastSentDupId };
      }
      if (cmd instanceof ReceiveMessageCommand) {
        const qUrl = (cmd.input as { QueueUrl: string }).QueueUrl;
        const qName = qUrl.split('/').pop()!;
        const q = state.queues.get(qName)!;
        const first = q.messages[0];
        if (!first) return { Messages: [] };
        return {
          Messages: [
            {
              MessageId: first.id,
              ReceiptHandle: first.receipt,
              Body: first.body,
              Attributes: { SentTimestamp: first.sentMs },
            },
          ],
        };
      }
      if (cmd instanceof DeleteMessageCommand) {
        const input = cmd.input as { QueueUrl: string; ReceiptHandle: string };
        const qName = input.QueueUrl.split('/').pop()!;
        const q = state.queues.get(qName)!;
        q.messages = q.messages.filter((m) => m.receipt !== input.ReceiptHandle);
        return {};
      }
      if (cmd instanceof DeleteQueueCommand) {
        const qUrl = (cmd.input as { QueueUrl: string }).QueueUrl;
        const qName = qUrl.split('/').pop()!;
        deletedQueuesAttempted.add(qName);
        state.deletedQueueUrls.push(qUrl);
        if (failOn.deleteQueueErr) throw failOn.deleteQueueErr;
        state.queues.delete(qName);
        state.deletedLog.push(`queue:${qName}`);
        return {};
      }
      throw new Error(`Unexpected SQS command`);
    },
  };

  let deleteScheduleCalls = 0;
  let scheduleStillPresentDeletesRemaining = failOn.scheduleStillPresentOnDeletesRemaining ?? 0;
  let scheduleVerifyFailRemaining = failOn.scheduleVerifyFailRemaining ?? 0;
  const schedulerClient = {
    async send(cmd: unknown) {
      if (cmd instanceof ListSchedulesCommand) {
        return { Schedules: Array.from(state.schedules.keys()).map((Name) => ({ Name })) };
      }
      if (cmd instanceof GetScheduleCommand) {
        const name = (cmd.input as { Name: string }).Name;
        if (deleteScheduleCalls > 0 && scheduleVerifyFailRemaining > 0) {
          scheduleVerifyFailRemaining -= 1;
          throw new Error('Transient GetSchedule verification failure');
        }
        const found = state.schedules.get(name);
        if (!found) {
          const err = new Error(`Schedule ${name} not found`);
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        return { Name: name, State: found.state, Target: { Arn: found.targetArn, Input: found.input } };
      }
      if (cmd instanceof CreateScheduleCommand) {
        const input = cmd.input as {
          Name: string;
          State: string;
          Target: { Arn: string; Input: string };
        };
        const targetArn = failOn.wrongScheduleTargetArn ?? input.Target.Arn;
        state.schedules.set(input.Name, {
          targetArn,
          input: input.Target.Input,
          state: input.State,
        });
        if (!failOn.neverDeliverSchedule) {
          const qName = input.Target.Arn.split(':').pop()!;
          const q = state.queues.get(qName);
          if (q) {
            state.msgCounter += 1;
            const parsedInput = JSON.parse(input.Target.Input) as Record<string, string>;
            q.messages.push({
              id: `sched_msg_${state.msgCounter}`,
              body: JSON.stringify({
                type: 'MONITOR_TICK',
                tickId: `exec-${state.msgCounter}`,
                scheduledAt: new Date(nowMs).toISOString(),
                source: failOn.corruptDeliveredSource ? 'manual-spoof' : parsedInput.source,
              }),
              receipt: `sched_rcpt_${state.msgCounter}`,
              sentMs: String(nowMs),
            });
          }
        }
        return {};
      }
      if (cmd instanceof DeleteScheduleCommand) {
        const name = (cmd.input as { Name: string }).Name;
        deleteScheduleCalls += 1;
        if (!state.schedules.has(name)) {
          const err = new Error(`Schedule ${name} not found`);
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (scheduleStillPresentDeletesRemaining > 0) {
          scheduleStillPresentDeletesRemaining -= 1;
          return {};
        }
        state.schedules.delete(name);
        state.deletedLog.push(`schedule:${name}`);
        return {};
      }
      throw new Error('Unexpected Scheduler command');
    },
  };

  let pollCallNum = 0;
  const deps: AwsProofDeps = {
    now: () => new Date(nowMs),
    randomHex: () => 'abcdef',
    sleep: async (ms, signal) => {
      nowMs += ms;
      pollCallNum += 1;
      if (overrides.onPollTriggerAbort && pollCallNum === 1) {
        overrides.onPollTriggerAbort.abort();
      }
      if (signal?.aborted) {
        throw new Error('AWS proof aborted by caller');
      }
    },
    createDdbClients: () => ({
      baseClient,
      docClient: {} as unknown as import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient,
    }),
    createSqsClient: () => sqsClient,
    createSchedulerClient: () => schedulerClient,
    ensureTableFn: overrides.ensureTableFn,
    createReposFn: () => repos,
    apiHandlerFactory: failOn.breakProtectedApiAuth
      ? () => async () => ({ statusCode: 200, headers: {}, body: '{}' })
      : undefined,
  };

  return { deps, state, repos };
}

describe('B5 AWS end-to-end proof orchestrator (offline mocked suite)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T00:00:00+05:30'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes end-to-end mocked flow with PASS, zero live HTTP fetches, strict resource cleanup, and untouched pre-existing resources', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const { deps, state } = makeMockInfraDeps();
      const report = await runAwsProof(
        { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566', schedulerTimeoutMs: 5000 },
        deps
      );

      expect(report.errors).toEqual([]);
      expect(report.overallResult).toBe('PASS');
      expect(report.environment).toBe('LOCAL_AWS_EMULATION');
      expect(report.dataLabel).toBe('SIMULATED');
      expect(report.stages).toHaveLength(12);
      expect(report.stages.every((s) => s.status === 'PASS')).toBe(true);
      expect(report.evidence.riskLevel).toBe('CRITICAL');
      expect(report.evidence.dashboardNotificationCount).toBe(1);
      expect(report.evidence.duplicateReplayMessageMatched).toBe(true);
      expect(report.evidence.duplicateReplayDueCount).toBe(1);
      expect(report.evidence.duplicateReplayLogicalTickId).toBe(report.evidence.logicalTickId);
      expect(report.evidence.duplicateReplayPriorTickMarkerVerified).toBe(true);
      expect(report.evidence.duplicateReplayLeaseClaimsAttempted).toBe(0);
      expect(report.evidence.duplicateReplayCommitsAttempted).toBe(0);
      expect(report.evidence.duplicateReplayHistoryDelta).toBe(0);
      expect(report.evidence.duplicateReplayNotificationDelta).toBe(0);
      expect(report.evidence.duplicateReplayDashboardDelta).toBe(0);
      expect(report.evidence.duplicateReplayEvidenceKind).toBe('OBSERVED_IDEMPOTENT_BEHAVIOR');
      expect(report.evidence.protectedApiUnauthStatus).toBe(401);
      expect(report.evidence.protectedApiInvalidStatus).toBe(401);
      expect(report.evidence.protectedApiAuthorizedStatus).toBe(200);
      expect(report.cleanup.succeeded).toBe(true);
      expect(report.cleanup.status).toBe('DELETED_AND_VERIFIED');
      expect(report.cleanup.unverified).toEqual([]);
      expect(report.cleanup.verifiedAbsent.length).toBe(4);

      // Zero live Railway / Telegram fetch calls made!
      expect(fetchSpy).not.toHaveBeenCalled();

      // Pre-existing resources untouched; isolated proof resources deleted
      expect(state.tables.has('FogMode')).toBe(true);
      expect(state.tables.has(report.resources.tableName)).toBe(false);
      expect(state.queues.has('fog-monitor')).toBe(true);
      expect(state.queues.get('fog-monitor')!.messages).toHaveLength(1);
      expect(state.queues.has('fog-monitor-dlq')).toBe(true);
      expect(state.schedules.has('fog-monitor-1m')).toBe(true);

      const formatted = formatAwsProofHumanReport(report);
      expect(formatted).toContain('FINAL RESULT: PASS');
      expect(formatted).toContain('Train data: SIMULATED');
      expect(formatted).toContain('Cleanup: status=DELETED_AND_VERIFIED');
      expect(formatted).toContain('Observed idempotent behavior');
      expect(formatted).not.toContain('existing app resources untouched');
      expect(JSON.stringify(report)).not.toContain('x-journey-token');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects non-local, invalid, or unsafe AWS endpoints and unsafe queue URLs before sending any commands', async () => {
    const createClientSpy = vi.fn();
    const res1 = await runAwsProof(
      { ddbEndpoint: 'https://dynamodb.ap-south-1.amazonaws.com', localstackEndpoint: 'http://127.0.0.1:4566' },
      { createDdbClients: createClientSpy }
    );
    expect(res1.overallResult).toBe('FAIL');
    expect(res1.cleanup.status).toBe('NOTHING_CREATED');
    expect(res1.cleanup.succeeded).toBe(true);
    expect(createClientSpy).not.toHaveBeenCalled();

    const res2 = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'https://sqs.us-east-1.amazonaws.com' },
      makeMockInfraDeps().deps
    );
    expect(res2.overallResult).toBe('FAIL');
    expect(res2.errors[0]).toMatch(/non-local LocalStack host/i);

    expect(() => validateSafeLocalStackEndpoint('ftp://127.0.0.1:4566')).toThrow(/protocol/i);
    expect(() =>
      validateSafeLocalQueueUrl(
        'https://sqs.us-east-1.amazonaws.com/123456789012/fog-monitor-proof-x',
        'http://127.0.0.1:4566',
        'fog-monitor-proof-x'
      )
    ).toThrow(/unsafe external SQS queue host/i);
    expect(() =>
      validateSafeLocalQueueUrl(
        'http://127.0.0.1:4566/000000000000/fog-monitor',
        'http://127.0.0.1:4566',
        'fog-monitor-proof-x'
      )
    ).toThrow(/does not match expected isolated queue/i);
  });

  it('fails closed when local emulators are unreachable or isolated names already exist, without modifying pre-existing resources', async () => {
    const noDdb = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { listTables: new Error('ECONNREFUSED 127.0.0.1:8000') } }).deps
    );
    expect(noDdb.overallResult).toBe('FAIL');
    expect(noDdb.stages[0]?.status).toBe('FAIL');
    expect(noDdb.errors[0]).toMatch(/Start DynamoDB Local|ECONNREFUSED/);

    const noLs = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { listQueues: new Error('ECONNREFUSED 127.0.0.1:4566') } }).deps
    );
    expect(noLs.overallResult).toBe('FAIL');
    expect(noLs.stages.find((s) => s.key === 'localstack_reachable')?.status).toBe('FAIL');

    const collision = makeMockInfraDeps({ failOn: { preExistingTable: true } });
    const colRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      collision.deps
    );
    expect(colRes.overallResult).toBe('FAIL');
    expect(colRes.errors[0]).toMatch(/pre-existing table/i);
    // Refused table was NOT created by us -> cleanup MUST NOT delete it!
    expect(colRes.cleanup.deleted).toEqual([]);
  });

  it('cleans up partially initialized resources (table + DLQ only) when DLQ attrs check or main queue creation fails', async () => {
    const dlqAttrsFail = makeMockInfraDeps({
      failOn: { getDlqAttrsErr: new Error('Simulated DLQ GetQueueAttributes failure') },
    });
    const res = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      dlqAttrsFail.deps
    );
    expect(res.overallResult).toBe('FAIL');
    expect(res.cleanup.succeeded).toBe(true);
    expect(res.cleanup.status).toBe('DELETED_AND_VERIFIED');
    expect(res.cleanup.deleted).toContain(`table:${res.resources.tableName}`);
    expect(res.cleanup.deleted).toContain(`dlq:${res.resources.dlqName}`);
    expect(res.cleanup.deleted).not.toContain(`queue:${res.resources.mainQueueName}`);
    expect(dlqAttrsFail.state.tables.has('FogMode')).toBe(true);

    const createMainFail = makeMockInfraDeps({
      failOn: { createMainQueue: new Error('Simulated main queue creation error') },
    });
    const ambRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      createMainFail.deps
    );
    expect(ambRes.overallResult).toBe('FAIL');
    expect(ambRes.cleanup.succeeded).toBe(false);
    expect(ambRes.cleanup.status).toBe('UNVERIFIED_OWNERSHIP');
    expect(ambRes.cleanup.deleted).toContain(`table:${ambRes.resources.tableName}`);
    expect(ambRes.cleanup.deleted).toContain(`dlq:${ambRes.resources.dlqName}`);
    expect(ambRes.cleanup.deleted).not.toContain(`queue:${ambRes.resources.mainQueueName}`);
    expect(ambRes.cleanup.unverified).toContain(`queue:${ambRes.resources.mainQueueName}`);
    expect(createMainFail.state.tables.has('FogMode')).toBe(true);
  });

  it('fails Stage D cleanly on scheduler delivery timeout (never injects fake SQS tick) and on wrong schedule target ARN', async () => {
    const timeoutRes = await runAwsProof(
      {
        ddbEndpoint: 'http://127.0.0.1:8000',
        localstackEndpoint: 'http://127.0.0.1:4566',
        schedulerTimeoutMs: 60,
        pollIntervalMs: 25,
      },
      makeMockInfraDeps({ failOn: { neverDeliverSchedule: true } }).deps
    );
    expect(timeoutRes.overallResult).toBe('FAIL');
    expect(timeoutRes.stages.find((s) => s.key === 'scheduler_delivered_tick')?.status).toBe('FAIL');
    expect(timeoutRes.cleanup.succeeded).toBe(true);

    const wrongTarget = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({
        failOn: { wrongScheduleTargetArn: 'arn:aws:sqs:us-east-1:000000000000:fog-monitor' },
      }).deps
    );
    expect(wrongTarget.overallResult).toBe('FAIL');
    expect(wrongTarget.errors[0]).toMatch(/target ARN mismatch/i);
    expect(wrongTarget.cleanup.succeeded).toBe(true);
  });

  it('fails closed on corrupted tick source, DDB commit failure, outbox failure, broken API auth, duplicate history mutation, interrupt, and cleanup failure with secret redaction', async () => {
    const badSrc = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { corruptDeliveredSource: true } }).deps
    );
    expect(badSrc.overallResult).toBe('FAIL');
    expect(badSrc.stages.find((s) => s.key === 'worker_processed_tick')?.status).toBe('FAIL');

    const ddbFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { commitTickErr: new Error('Simulated DDB TransactWrite failure') } }).deps
    );
    expect(ddbFail.overallResult).toBe('FAIL');

    const outboxFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { saveDashErr: new Error('Dashboard persistence failed') } }).deps
    );
    expect(outboxFail.overallResult).toBe('FAIL');
    expect(outboxFail.stages.find((s) => s.key === 'dashboard_delivered')?.status).toBe('FAIL');

    const badApiAuth = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { breakProtectedApiAuth: true } }).deps
    );
    expect(badApiAuth.overallResult).toBe('FAIL');
    expect(badApiAuth.stages.find((s) => s.key === 'protected_api_verified')?.status).toBe('FAIL');

    const dupFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({ failOn: { duplicateCreatesExtraHistory: true } }).deps
    );
    expect(dupFail.overallResult).toBe('FAIL');
    expect(dupFail.stages.find((s) => s.key === 'duplicate_tick_verified')?.status).toBe('FAIL');

    // Ctrl+C / AbortController during scheduler wait -> aborts cleanly & cleans up
    const ac = new AbortController();
    const aborted = await runAwsProof(
      {
        ddbEndpoint: 'http://127.0.0.1:8000',
        localstackEndpoint: 'http://127.0.0.1:4566',
        schedulerTimeoutMs: 5000,
        pollIntervalMs: 25,
        signal: ac.signal,
      },
      makeMockInfraDeps({ failOn: { neverDeliverSchedule: true }, onPollTriggerAbort: ac }).deps
    );
    expect(aborted.overallResult).toBe('FAIL');
    expect(aborted.errors[0]).toMatch(/aborted/i);
    expect(aborted.cleanup.succeeded).toBe(true);

    // Cleanup failure redacts secrets/paths and returns non-passing overallResult + manual commands
    const cleanupFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({
        failOn: {
          deleteTableErr: new Error(
            'Delete error at C:\\Users\\Example\\secret Bearer secret_token_12345 rr_live_key_abcdef123456'
          ),
        },
      }).deps
    );
    expect(cleanupFail.cleanup.succeeded).toBe(false);
    expect(cleanupFail.overallResult).toBe('FAIL');
    expect(cleanupFail.cleanup.manualRecoveryCommands[0]).toContain(cleanupFail.resources.tableName);
    const serialized = JSON.stringify(cleanupFail);
    expect(serialized).not.toContain('secret_token_12345');
    expect(serialized).not.toContain('rr_live_key_abcdef123456');
    expect(serialized).not.toContain('C:\\Users\\Example');

    expect(
      redactProofMessage('bot1234567:SecretTokenXYZ Bearer mytok_999999 /home/alice/.env')
    ).toBe('[REDACTED] [REDACTED] [REDACTED]');
    expect(
      buildIsolatedResourceNames(new Date('2026-12-19T00:00:00Z'), 'A1B2C3').tableName
    ).toMatch(/^FogMode_proof_[a-z0-9]+_a1b2c3$/);
    expect(parseAwsProofArgs(['--json', '--scheduler-timeout-ms', '90000'])).toEqual({
      json: true,
      schedulerTimeoutMs: 90000,
    });
    expect(() => parseAwsProofArgs(['--unknown'])).toThrow(/Unknown aws:proof argument/);
    expect(() =>
      validateSafeLocalQueueUrl('', 'http://127.0.0.1:4566', 'fog-monitor-proof-x')
    ).toThrow(/empty/i);
  });

  // =========================================================================
  // B5-01 REGRESSION TESTS: Queue partial creation cleanup & URL safety
  // =========================================================================
  it('B5-01: cleans up DLQ via trusted local URL when CreateQueue returns malformed, external, or wrong-queue URL', async () => {
    for (const badUrl of [
      '',
      'https://sqs.us-east-1.amazonaws.com/123456789012/fog-monitor-proof-x',
      'http://127.0.0.1:4566/000000000000/fog-monitor',
    ]) {
      const mock = makeMockInfraDeps({ failOn: { dlqReturnedUrl: badUrl } });
      const res = await runAwsProof(
        { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
        mock.deps
      );
      expect(res.overallResult).toBe('FAIL');
      expect(res.cleanup.succeeded).toBe(true);
      expect(res.cleanup.status).toBe('DELETED_AND_VERIFIED');
      expect(res.cleanup.deleted).toContain(`dlq:${res.resources.dlqName}`);
      expect(res.cleanup.verifiedAbsent).toContain(`dlq:${res.resources.dlqName}`);
      expect(res.cleanup.deleted).toContain(`table:${res.resources.tableName}`);
      // Deleted strictly via trusted local proof URL — NEVER via external/wrong URL!
      expect(mock.state.deletedQueueUrls).toEqual([
        `http://127.0.0.1:4566/000000000000/${res.resources.dlqName}`,
      ]);
      expect(mock.state.queues.has(res.resources.dlqName)).toBe(false);
      expect(mock.state.queues.has('fog-monitor')).toBe(true);
      expect(mock.state.queues.has('fog-monitor-dlq')).toBe(true);
    }
  });

  it('B5-01: cleans up both main queue and DLQ when main CreateQueue returns malformed URL, handles failed delete/verify, collision, and ambiguous CreateQueue', async () => {
    const mainMalformed = makeMockInfraDeps({ failOn: { mainReturnedUrl: 'not-a-valid-url' } });
    const mainRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      mainMalformed.deps
    );
    expect(mainRes.overallResult).toBe('FAIL');
    expect(mainRes.cleanup.succeeded).toBe(true);
    expect(mainRes.cleanup.status).toBe('DELETED_AND_VERIFIED');
    expect(mainRes.cleanup.deleted).toContain(`queue:${mainRes.resources.mainQueueName}`);
    expect(mainRes.cleanup.deleted).toContain(`dlq:${mainRes.resources.dlqName}`);
    expect(mainMalformed.state.queues.has(mainRes.resources.mainQueueName)).toBe(false);
    expect(mainMalformed.state.queues.has(mainRes.resources.dlqName)).toBe(false);

    const deleteFail = makeMockInfraDeps({
      failOn: { dlqReturnedUrl: '', deleteQueueErr: new Error('SQS DeleteQueue failed') },
    });
    const delFailRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      deleteFail.deps
    );
    expect(delFailRes.overallResult).toBe('FAIL');
    expect(delFailRes.cleanup.succeeded).toBe(false);
    expect(delFailRes.cleanup.status).toBe('CLEANUP_FAILED');
    expect(delFailRes.cleanup.failed[0]?.resource).toBe(`dlq:${delFailRes.resources.dlqName}`);
    expect(delFailRes.cleanup.manualRecoveryCommands.join('\n')).toContain('sqs delete-queue');

    const verifyFail = makeMockInfraDeps({
      failOn: {
        dlqReturnedUrl: '',
        getQueueUrlAfterDeleteErr: new Error('LocalStack verification timeout'),
      },
    });
    const verifyRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      verifyFail.deps
    );
    expect(verifyRes.overallResult).toBe('FAIL');
    expect(verifyRes.cleanup.succeeded).toBe(false);
    expect(verifyRes.cleanup.status).toBe('CLEANUP_FAILED');

    const collisionMock = makeMockInfraDeps({ failOn: { preExistingDlq: true } });
    const colRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      collisionMock.deps
    );
    expect(colRes.overallResult).toBe('FAIL');
    expect(colRes.errors[0]).toMatch(/pre-existing queue/i);
    expect(colRes.cleanup.deleted).not.toContain(`dlq:${colRes.resources.dlqName}`);

    const ambiguousQueueMock = makeMockInfraDeps({ failOn: { createDlqErr: new Error('Socket hang up') } });
    const ambRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      ambiguousQueueMock.deps
    );
    expect(ambRes.overallResult).toBe('FAIL');
    expect(ambRes.cleanup.succeeded).toBe(false);
    expect(ambRes.cleanup.status).toBe('UNVERIFIED_OWNERSHIP');
    expect(ambRes.cleanup.unverified).toContain(`dlq:${ambRes.resources.dlqName}`);
  });

  // =========================================================================
  // B5-02 REGRESSION TESTS: Duplicate replay message validation & measured evidence
  // =========================================================================
  it('B5-02: fails Stage G when duplicate replay consumes wrong source, scheduledAt, tickId, type, unrelated messageId, non-due journey, or handler error', async () => {
    const scenarios: Array<{
      name: string;
      failOn: NonNullable<Parameters<typeof makeMockInfraDeps>[0]>['failOn'];
      match: RegExp;
    }> = [
      { name: 'wrong source', failOn: { dupMutateBody: { source: 'spoofed-source' } }, match: /source mismatch/i },
      { name: 'wrong scheduledAt', failOn: { dupMutateBody: { scheduledAt: '2026-12-19T02:00:00.000Z' } }, match: /scheduledAt mismatch/i },
      { name: 'wrong input tickId', failOn: { dupMutateBody: { tickId: 'unexpected-tick-id' } }, match: /input tickId mismatch/i },
      { name: 'wrong type', failOn: { dupMutateBody: { type: 'OTHER_EVENT' } }, match: /event type/i },
      { name: 'unrelated MessageId', failOn: { dupConsumeWrongMessageId: true }, match: /Unexpected SQS message ID/i },
      { name: 'wrong derived logical tickId', failOn: { dupCorruptStageETickMarker: true }, match: /Derived duplicate logical tickId/i },
      { name: 'journey not due', failOn: { dupJourneyNotDue: true }, match: /due=false/i },
      { name: 'handler failure', failOn: { dupHandlerErr: new Error('Injected tick store error') }, match: /failed=1/i },
    ];

    for (const s of scenarios) {
      const res = await runAwsProof(
        { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
        makeMockInfraDeps({ failOn: s.failOn }).deps
      );
      expect(res.overallResult, s.name).toBe('FAIL');
      const dupStage = res.stages.find((st) => st.key === 'duplicate_tick_verified');
      expect(dupStage?.status, s.name).toBe('FAIL');
      expect(dupStage?.detail, s.name).toMatch(s.match);
      expect(res.cleanup.succeeded, s.name).toBe(true);
    }
  });

  // =========================================================================
  // B5-03 & B5-04 REGRESSION TESTS: DDB partial creation, ownership & post-finally buildReport
  // =========================================================================
  it('B5-03: deletes DynamoDB table created before TTL, schema, or GSI1 failures, and handles post-delete verify failure + UNVERIFIED_OWNERSHIP', async () => {
    for (const failOn of [
      { updateTtlErr: new Error('TTL update rejected') },
      { badSchema: true },
      { missingGsi: true },
    ]) {
      const mock = makeMockInfraDeps({ failOn });
      const res = await runAwsProof(
        { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
        mock.deps
      );
      expect(res.overallResult).toBe('FAIL');
      expect(res.cleanup.succeeded).toBe(true);
      expect(res.cleanup.status).toBe('DELETED_AND_VERIFIED');
      expect(res.cleanup.deleted).toContain(`table:${res.resources.tableName}`);
      expect(res.cleanup.verifiedAbsent).toContain(`table:${res.resources.tableName}`);
      expect(mock.state.tables.has(res.resources.tableName)).toBe(false);
      expect(mock.state.tables.has('FogMode')).toBe(true);
    }

    // Ambiguous CreateTable failure before ownership is confirmed -> UNVERIFIED_OWNERSHIP (do not blindly delete)
    const createFailMock = makeMockInfraDeps({
      failOn: { createTableErr: new Error('DDB request timed out') },
    });
    const createFailRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      createFailMock.deps
    );
    expect(createFailRes.overallResult).toBe('FAIL');
    expect(createFailRes.cleanup.succeeded).toBe(false);
    expect(createFailRes.cleanup.status).toBe('UNVERIFIED_OWNERSHIP');
    expect(createFailRes.cleanup.deleted).not.toContain(`table:${createFailRes.resources.tableName}`);
    expect(createFailRes.cleanup.unverified).toContain(`table:${createFailRes.resources.tableName}`);
    expect(createFailRes.cleanup.manualRecoveryCommands.join('\n')).toContain('describe-table');

    // Opaque injected ensureTableFn throws -> UNVERIFIED_OWNERSHIP
    const opaqueFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({
        ensureTableFn: async () => {
          throw new Error('Opaque bootstrap error');
        },
      }).deps
    );
    expect(opaqueFail.overallResult).toBe('FAIL');
    expect(opaqueFail.cleanup.succeeded).toBe(false);
    expect(opaqueFail.cleanup.status).toBe('UNVERIFIED_OWNERSHIP');
    expect(opaqueFail.cleanup.unverified).toContain(`table:${opaqueFail.resources.tableName}`);

    // Post-delete DescribeTable absence check returns non-NotFound error -> CLEANUP_FAILED
    const postDeleteErr = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({
        failOn: { describeTableAfterDeleteErr: new Error('DDB verification timeout') },
      }).deps
    );
    expect(postDeleteErr.overallResult).toBe('FAIL');
    expect(postDeleteErr.cleanup.succeeded).toBe(false);
    expect(postDeleteErr.cleanup.status).toBe('CLEANUP_FAILED');
  });

  it('B5-04: report is finalized AFTER finally so Stage H cleanup failure forces overallResult=FAIL even when Stages A-G all PASS', async () => {
    const postDupCleanupFail = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      makeMockInfraDeps({
        failOn: { deleteTableErr: new Error('Injected post-proof table delete failure') },
      }).deps
    );

    const execStages = postDupCleanupFail.stages.filter((s) => s.key !== 'cleanup_completed');
    expect(execStages).toHaveLength(11);
    expect(execStages.every((s) => s.status === 'PASS')).toBe(true);
    expect(postDupCleanupFail.stages.find((s) => s.key === 'cleanup_completed')?.status).toBe('FAIL');
    expect(postDupCleanupFail.cleanup.succeeded).toBe(false);
    expect(postDupCleanupFail.cleanup.status).toBe('CLEANUP_FAILED');
    expect(postDupCleanupFail.overallResult).toBe('FAIL');
    expect(formatAwsProofHumanReport(postDupCleanupFail)).toContain('FINAL RESULT: FAIL');
    expect(formatAwsProofHumanReport(postDupCleanupFail)).toContain('Cleanup: status=CLEANUP_FAILED');
  });

  it('PR#6: retains schedule ownership when first absence check fails, retries cleanly in finally (including NotFound on already-absent delete), and emits recovery command on persistent verify failure', async () => {
    // Case A: First DeleteScheduleCommand leaves schedule present so Stage D GetScheduleCommand fails;
    // finally retains ownership, retries DeleteScheduleCommand, verifies absence, avoids duplicate counts,
    // and keeps overallResult=FAIL without touching pre-existing fog-monitor-1m.
    const orphanMock = makeMockInfraDeps({
      failOn: { scheduleStillPresentOnDeletesRemaining: 1 },
    });
    const orphanRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      orphanMock.deps
    );
    const schedId = `schedule:${orphanRes.resources.scheduleName}`;
    expect(orphanRes.stages.find((s) => s.key === 'scheduler_delivered_tick')?.status).toBe('FAIL');
    expect(orphanRes.overallResult).toBe('FAIL');
    expect(orphanRes.cleanup.status).toBe('DELETED_AND_VERIFIED');
    expect(orphanRes.cleanup.succeeded).toBe(true);
    expect(orphanRes.cleanup.attempted.filter((x) => x === schedId)).toHaveLength(1);
    expect(orphanRes.cleanup.deleted.filter((x) => x === schedId)).toHaveLength(1);
    expect(orphanRes.cleanup.verifiedAbsent.filter((x) => x === schedId)).toHaveLength(1);
    expect(orphanMock.state.schedules.has(orphanRes.resources.scheduleName)).toBe(false);
    expect(orphanMock.state.schedules.has('fog-monitor-1m')).toBe(true);
    expect(orphanMock.state.deletedLog).not.toContain('schedule:fog-monitor-1m');

    // Case B: First DeleteScheduleCommand really removed schedule, first GetScheduleCommand threw transient error;
    // finally retry gets ResourceNotFoundException on DeleteScheduleCommand, verifies absence via GetScheduleCommand,
    // avoids duplicate cleanup counts, and preserves Stage D FAIL -> overallResult=FAIL.
    const transientMock = makeMockInfraDeps({
      failOn: { scheduleVerifyFailRemaining: 1 },
    });
    const transientRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      transientMock.deps
    );
    const transientSchedId = `schedule:${transientRes.resources.scheduleName}`;
    expect(transientRes.stages.find((s) => s.key === 'scheduler_delivered_tick')?.status).toBe('FAIL');
    expect(transientRes.overallResult).toBe('FAIL');
    expect(transientRes.cleanup.status).toBe('DELETED_AND_VERIFIED');
    expect(transientRes.cleanup.succeeded).toBe(true);
    expect(transientRes.cleanup.attempted.filter((x) => x === transientSchedId)).toHaveLength(1);
    expect(transientRes.cleanup.deleted.filter((x) => x === transientSchedId)).toHaveLength(1);
    expect(transientRes.cleanup.verifiedAbsent.filter((x) => x === transientSchedId)).toHaveLength(1);
    expect(transientMock.state.schedules.has(transientRes.resources.scheduleName)).toBe(false);
    expect(transientMock.state.schedules.has('fog-monitor-1m')).toBe(true);

    // Case C: Persistent absence verification failure -> CLEANUP_FAILED, overallResult=FAIL, and exact local recovery command
    const persistentMock = makeMockInfraDeps({
      failOn: { scheduleStillPresentOnDeletesRemaining: 10 },
    });
    const persistentRes = await runAwsProof(
      { ddbEndpoint: 'http://127.0.0.1:8000', localstackEndpoint: 'http://127.0.0.1:4566' },
      persistentMock.deps
    );
    expect(persistentRes.overallResult).toBe('FAIL');
    expect(persistentRes.cleanup.status).toBe('CLEANUP_FAILED');
    expect(persistentRes.cleanup.succeeded).toBe(false);
    expect(persistentRes.cleanup.failed[0]?.resource).toBe(`schedule:${persistentRes.resources.scheduleName}`);
    expect(persistentRes.cleanup.manualRecoveryCommands).toContain(
      `aws --endpoint-url=http://127.0.0.1:4566 scheduler delete-schedule --name ${persistentRes.resources.scheduleName}`
    );
    expect(persistentMock.state.schedules.has('fog-monitor-1m')).toBe(true);
    expect(persistentMock.state.deletedLog).not.toContain('schedule:fog-monitor-1m');
  });
});
