import { spawn, execFileSync } from 'node:child_process';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { createDynamoClients } from '../repositories/dynamoClient';

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // ignore if already exited
  }
}

async function startServer() {
  const proc = spawn('npx', ['tsx', 'backend/dev/apiServer.ts'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
    env: {
      ...process.env,
      FOGMODE_STORAGE: 'dynamodb',
      DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
      DYNAMODB_TABLE_NAME: 'FogMode',
    },
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:3001/health');
      if (r.ok) return { proc, health: (await r.json()) as { storageMode: string } };
    } catch {
      // waiting for server bind
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  killTree(proc.pid);
  throw new Error(`api:dev:ddb failed to start: ${logs}`);
}

async function main(): Promise<void> {
  let createdId: string | null = null;
  try {
    const s1 = await startServer();
    const postRes = await fetch('http://127.0.0.1:3001/journeys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '12367',
        trainADate: '2026-12-10',
        trainBNumber: '20801',
        trainBDate: '2026-12-10',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
      }),
    });
    const created = (await postRes.json()) as { journeyId: string };
    createdId = created.journeyId;
    killTree(s1.proc.pid);
    await new Promise((r) => setTimeout(r, 500));

    const s2 = await startServer();
    try {
      const riskRes = await fetch(`http://127.0.0.1:3001/journeys/${createdId}/risk`);
      const riskBody = (await riskRes.json()) as {
        evaluation: { level: string; dataLabel: string };
      };
      console.log(
        JSON.stringify(
          {
            process1Storage: s1.health.storageMode,
            createStatus: postRes.status,
            journeyId: createdId,
            process2Storage: s2.health.storageMode,
            riskAfterRestartStatus: riskRes.status,
            riskLevel: riskBody.evaluation.level,
            dataLabel: riskBody.evaluation.dataLabel,
          },
          null,
          2
        )
      );
    } finally {
      killTree(s2.proc.pid);
    }
  } finally {
    if (createdId) {
      const { docClient } = createDynamoClients({ endpoint: 'http://127.0.0.1:8000' });
      await docClient.send(
        new DeleteCommand({
          TableName: 'FogMode',
          Key: { PK: `JOURNEY#${createdId}`, SK: 'META' },
        })
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
