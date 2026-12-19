import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { describe, expect, it } from 'vitest';
import { createDynamoClients } from '../repositories/dynamoClient';
import { runAwsProof } from '../services/awsProof';

const ddbEndpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
const lsEndpoint = process.env.SQS_ENDPOINT ?? 'http://127.0.0.1:4566';

function isMissingResourceError(err: unknown): boolean {
  const rec = err as { name?: string; Code?: string; message?: string } | undefined;
  const tag = `${rec?.name ?? ''} ${rec?.Code ?? ''} ${rec?.message ?? ''}`;
  return (
    tag.includes('ResourceNotFoundException') ||
    tag.includes('QueueDoesNotExist') ||
    tag.includes('NonExistentQueue') ||
    tag.includes('NotFound')
  );
}

describe('B5 AWS end-to-end local proof (DynamoDB Local + LocalStack)', () => {
  it(
    'executes full isolated LocalStack Scheduler -> SQS -> monitorTick -> DynamoDB -> Outbox -> DashboardSink -> Protected API -> duplicate replay -> cleanup without touching pre-existing resources',
    async () => {
      const creds = { accessKeyId: 'test', secretAccessKey: 'test' };
      const { baseClient } = createDynamoClients({ endpoint: ddbEndpoint, profile: 'demo' });
      const sqs = new SQSClient({ region: 'us-east-1', endpoint: lsEndpoint, credentials: creds });
      const scheduler = new SchedulerClient({
        region: 'us-east-1',
        endpoint: lsEndpoint,
        credentials: creds,
      });

      // Check specific optional pre-existing app resources without assuming whole emulator state is static
      let fogModeTableExistedBefore = false;
      try {
        await baseClient.send(new DescribeTableCommand({ TableName: 'FogMode' }));
        fogModeTableExistedBefore = true;
      } catch (err) {
        if (!isMissingResourceError(err)) throw err;
      }

      let scheduleStateBefore: string | undefined;
      try {
        const sched = await scheduler.send(new GetScheduleCommand({ Name: 'fog-monitor-1m' }));
        scheduleStateBefore = sched.State;
      } catch (err) {
        if (!isMissingResourceError(err)) throw err;
      }

      const checkQueueDepth = async (queueName: string): Promise<string | undefined> => {
        try {
          const urlRes = await sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));
          if (!urlRes.QueueUrl) return undefined;
          const qAttrs = await sqs.send(
            new GetQueueAttributesCommand({
              QueueUrl: urlRes.QueueUrl,
              AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
            })
          );
          return `${qAttrs.Attributes?.ApproximateNumberOfMessages ?? '0'}:${qAttrs.Attributes?.ApproximateNumberOfMessagesNotVisible ?? '0'}`;
        } catch (err) {
          if (isMissingResourceError(err)) return undefined;
          throw err;
        }
      };

      const mainQueueDepthBefore = await checkQueueDepth('fog-monitor');
      const dlqDepthBefore = await checkQueueDepth('fog-monitor-dlq');

      const report = await runAwsProof({
        ddbEndpoint,
        localstackEndpoint: lsEndpoint,
        schedulerTimeoutMs: 85_000,
      });

      expect(report.overallResult).toBe('PASS');
      expect(report.environment).toBe('LOCAL_AWS_EMULATION');
      expect(report.dataLabel).toBe('SIMULATED');
      expect(report.stages.every((s) => s.status === 'PASS')).toBe(true);
      expect(report.evidence.riskLevel).toBe('CRITICAL');
      expect(report.evidence.dashboardNotificationCount).toBe(1);
      expect(report.evidence.duplicateReplayMessageMatched).toBe(true);
      expect(report.evidence.duplicateReplayDueCount).toBe(1);
      expect(report.evidence.duplicateReplayPriorTickMarkerVerified).toBe(true);
      expect(report.evidence.duplicateReplayLeaseClaimsAttempted).toBe(0);
      expect(report.evidence.duplicateReplayCommitsAttempted).toBe(0);
      expect(report.evidence.duplicateReplayHistoryDelta).toBe(0);
      expect(report.evidence.duplicateReplayNotificationDelta).toBe(0);
      expect(report.evidence.duplicateReplayDashboardDelta).toBe(0);
      expect(report.evidence.duplicateReplayEvidenceKind).toBe('OBSERVED_IDEMPOTENT_BEHAVIOR');
      expect(report.cleanup.succeeded).toBe(true);
      expect(report.cleanup.status).toBe('DELETED_AND_VERIFIED');
      expect(report.cleanup.unverified).toEqual([]);

      // Confirm all four isolated temporary proof resources are absent after cleanup
      await expect(
        baseClient.send(new DescribeTableCommand({ TableName: report.resources.tableName }))
      ).rejects.toThrow();
      await expect(
        sqs.send(new GetQueueUrlCommand({ QueueName: report.resources.mainQueueName }))
      ).rejects.toThrow();
      await expect(
        sqs.send(new GetQueueUrlCommand({ QueueName: report.resources.dlqName }))
      ).rejects.toThrow();
      await expect(
        scheduler.send(new GetScheduleCommand({ Name: report.resources.scheduleName }))
      ).rejects.toThrow();

      // Confirm specific pre-existing application resources remain intact if they existed
      if (fogModeTableExistedBefore) {
        const tableAfter = await baseClient.send(new DescribeTableCommand({ TableName: 'FogMode' }));
        expect(tableAfter.Table?.TableName).toBe('FogMode');
      }
      if (scheduleStateBefore !== undefined) {
        const schedAfter = await scheduler.send(new GetScheduleCommand({ Name: 'fog-monitor-1m' }));
        expect(schedAfter.State).toBe(scheduleStateBefore);
      }
      if (mainQueueDepthBefore !== undefined) {
        expect(await checkQueueDepth('fog-monitor')).toBe(mainQueueDepthBefore);
      }
      if (dlqDepthBefore !== undefined) {
        expect(await checkQueueDepth('fog-monitor-dlq')).toBe(dlqDepthBefore);
      }
    },
    140_000
  );
});
