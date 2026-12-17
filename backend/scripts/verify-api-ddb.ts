import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // ignore if already exited
  }
}

async function startServer(tableName: string) {
  const proc = spawn('npx', ['tsx', 'backend/dev/apiServer.ts'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
    env: {
      ...process.env,
      PORT: '3001',
      FOGMODE_PROFILE: 'demo',
      FOGMODE_STORAGE: 'dynamodb',
      DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
      DYNAMODB_TABLE_NAME: tableName,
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
  const tempTable = `FogMode_verify_api_${Date.now()}_${randomUUID().slice(0, 6)}`;
  const { baseClient, docClient } = createDynamoClients({ endpoint: 'http://127.0.0.1:8000' });
  const repos = createDynamoRepos(docClient, tempTable);

  await ensureFogModeTable(baseClient, tempTable);
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const arrA = new Date(nowMs - 3 * 60_000).toISOString();
    const depB = new Date(nowMs + 39 * 60_000).toISOString();
    const ttl = Math.floor(nowMs / 1000) + 600;

    // 42 min connection gap (arrA -> depB) - 25m req - 3m predicted buffer = +14m -> WATCH
    await repos.snapshots.put(
      {
        trainNumber: '99401',
        startDate: '2026-12-17',
        calls: [{ stationCode: 'PNBE', arrival: { at: arrA, provenance: 'observed' } }],
        sourceUpdatedAt: nowIso,
        fetchedAt: nowIso,
        label: 'SIMULATED',
        source: 'simulated',
      },
      ttl
    );
    await repos.snapshots.put(
      {
        trainNumber: '99402',
        startDate: '2026-12-17',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: new Date(nowMs + 10 * 60_000).toISOString(),
            departure: { at: depB, provenance: 'predicted' },
          },
        ],
        sourceUpdatedAt: nowIso,
        fetchedAt: nowIso,
        label: 'SIMULATED',
        source: 'simulated',
      },
      ttl
    );

    const s1 = await startServer(tempTable);
    const postRes = await fetch('http://127.0.0.1:3001/journeys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99401',
        trainADate: '2026-12-17',
        trainBNumber: '99402',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
        dataMode: 'SIMULATED',
      }),
    });
    if (postRes.status !== 201) {
      throw new Error(`POST /journeys failed with HTTP ${postRes.status}: ${await postRes.text()}`);
    }
    const created = (await postRes.json()) as { journeyId: string };
    const createdId = created.journeyId;
    killTree(s1.proc.pid);
    await new Promise((r) => setTimeout(r, 500));

    const s2 = await startServer(tempTable);
    try {
      const riskRes = await fetch(`http://127.0.0.1:3001/journeys/${createdId}/risk`);
      if (riskRes.status !== 200) {
        throw new Error(`GET /journeys/${createdId}/risk failed with HTTP ${riskRes.status}`);
      }
      const riskBody = (await riskRes.json()) as {
        evaluation: { level: string; dataLabel: string; availableMinutes?: number };
      };
      if (
        riskBody.evaluation.level !== 'WATCH' ||
        riskBody.evaluation.dataLabel !== 'SIMULATED'
      ) {
        throw new Error(
          `Unexpected risk evaluation after API restart: ${JSON.stringify(riskBody.evaluation)}`
        );
      }
      console.log(
        JSON.stringify(
          {
            tableName: tempTable,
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
    await baseClient.send(new DeleteTableCommand({ TableName: tempTable })).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
