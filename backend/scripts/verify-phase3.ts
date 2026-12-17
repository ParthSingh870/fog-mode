import { execFileSync } from 'node:child_process';
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { GetScheduleCommand, SchedulerClient } from '@aws-sdk/client-scheduler';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';

async function main(): Promise<void> {
  const { baseClient } = createDynamoClients({ endpoint: 'http://127.0.0.1:8000' });
  const suffix = Date.now();
  const demoTable = `FogMode_demo_verify_${suffix}`;
  const budgetTable = `FogMode_budget_verify_${suffix}`;
  const workerTable = `FogMode_wrk_verify_${suffix}`;
  const tempQueueName = `fog-verify-q-${suffix}`;
  const lsEndpoint = 'http://127.0.0.1:4566';
  const tempQueueUrl = `${lsEndpoint}/000000000000/${tempQueueName}`;
  const creds = { accessKeyId: 'test', secretAccessKey: 'test' };
  const sqs = new SQSClient({ region: 'us-east-1', endpoint: lsEndpoint, credentials: creds });
  const scheduler = new SchedulerClient({
    region: 'us-east-1',
    endpoint: lsEndpoint,
    credentials: creds,
  });

  try {
    await ensureFogModeTable(baseClient, demoTable);
    const demoOut = execFileSync('npx', ['tsx', 'backend/workers/demoMonitor.ts', '--scenario'], {
      env: {
        ...process.env,
        DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
        DEMO_TABLE_NAME: demoTable,
      },
      shell: true,
      encoding: 'utf8',
    });

    await ensureFogModeTable(baseClient, budgetTable);
    const budgetOut = execFileSync(
      'npx',
      ['tsx', 'scripts/budget-sync.ts', '--used', '15', '--limit', '500', '--table', budgetTable],
      {
        env: { ...process.env, DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000' },
        shell: true,
        encoding: 'utf8',
      }
    );

    const sched = await scheduler.send(new GetScheduleCommand({ Name: 'fog-monitor-1m' }));

    await ensureFogModeTable(baseClient, workerTable);
    await sqs.send(new CreateQueueCommand({ QueueName: tempQueueName }));
    const workerOut = execFileSync('npx', ['tsx', 'backend/workers/sqsWorker.ts', '--once'], {
      env: {
        ...process.env,
        DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
        SQS_ENDPOINT: lsEndpoint,
        SQS_QUEUE_URL: tempQueueUrl,
        DYNAMODB_TABLE_NAME: workerTable,
        FOGMODE_PROVIDER: 'simulated',
        SQS_WAIT_SECONDS: '1',
      },
      shell: true,
      encoding: 'utf8',
    });

    console.log('=== DEMO SCENARIO ===\n' + demoOut.trim());
    console.log('=== BUDGET SYNC (ISOLATED TABLE) ===\n' + budgetOut.trim());
    console.log(
      '=== SCHEDULER STATUS (READ-ONLY) ===\n' +
        JSON.stringify({ state: sched.State, rate: sched.ScheduleExpression }, null, 2)
    );
    console.log('=== WORKER --ONCE (ISOLATED QUEUE & TABLE) ===\n' + workerOut.trim());
  } finally {
    await Promise.allSettled([
      sqs.send(new DeleteQueueCommand({ QueueUrl: tempQueueUrl })),
      baseClient.send(new DeleteTableCommand({ TableName: demoTable })),
      baseClient.send(new DeleteTableCommand({ TableName: budgetTable })),
      baseClient.send(new DeleteTableCommand({ TableName: workerTable })),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
