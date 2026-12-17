import { spawn, execFileSync } from 'node:child_process';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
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

async function main(): Promise<void> {
  const { docClient } = createDynamoClients({ endpoint: 'http://127.0.0.1:8000' });
  const repos = createDynamoRepos(docClient, 'FogMode');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const etaA = new Date(nowMs + 10 * 60_000).toISOString();
  const etdB = new Date(nowMs + 51 * 60_000).toISOString();
  const ttl = Math.floor(nowMs / 1000) + 600;

  await repos.snapshots.put(
    {
      trainNumber: '99101',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: etaA, provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    ttl
  );

  await repos.snapshots.put(
    {
      trainNumber: '99102',
      startDate: '2026-12-17',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: new Date(nowMs + 12 * 60_000).toISOString(),
          departure: { at: etdB, provenance: 'observed' },
        },
      ],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    ttl
  );

  const proc = spawn(
    'sam',
    [
      'local',
      'start-api',
      '--docker-network',
      'sam-practice-network',
      '--warm-containers',
      'EAGER',
      '--port',
      '3000',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    }
  );

  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });

  let createdId: string | null = null;
  try {
    let health: unknown = null;
    for (let i = 0; i < 60; i++) {
      if (proc.exitCode !== null) throw new Error(`sam exited early (${proc.exitCode}): ${logs}`);
      try {
        const r = await fetch('http://127.0.0.1:3000/health');
        if (r.ok) {
          health = await r.json();
          break;
        }
        throw new Error(`SAM /health returned ${r.status}: ${await r.text()}`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('SAM /health returned')) {
          throw err;
        }
        // waiting for SAM HTTP socket
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!health) throw new Error(`sam timed out: ${logs}`);

    const postRes = await fetch('http://127.0.0.1:3000/journeys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trainANumber: '99101',
        trainADate: '2026-12-17',
        trainBNumber: '99102',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        profilePreset: 'luggage',
      }),
    });
    const created = (await postRes.json()) as { journeyId: string };
    createdId = created.journeyId;

    const riskRes = await fetch(`http://127.0.0.1:3000/journeys/${createdId}/risk`);
    const riskBody = (await riskRes.json()) as {
      evaluation: { level: string; naiveLevel?: string; dataLabel: string; availableMinutes?: number };
      explanation: { en: string };
    };

    const persistedOnHost = await repos.journeys.getById(createdId);

    console.log(
      JSON.stringify(
        {
          samHealth: health,
          createStatus: postRes.status,
          journeyId: createdId,
          persistedInDynamoFromHost: Boolean(persistedOnHost),
          riskStatus: riskRes.status,
          riskLevel: riskBody.evaluation.level,
          naiveLevel: riskBody.evaluation.naiveLevel,
          dataLabel: riskBody.evaluation.dataLabel,
          availableMinutes: riskBody.evaluation.availableMinutes,
          explanationEn: riskBody.explanation.en,
        },
        null,
        2
      )
    );
  } finally {
    killTree(proc.pid);
    if (createdId) {
      await docClient.send(
        new DeleteCommand({
          TableName: 'FogMode',
          Key: { PK: `JOURNEY#${createdId}`, SK: 'META' },
        })
      );
    }
    await docClient.send(
      new DeleteCommand({
        TableName: 'FogMode',
        Key: { PK: 'SNAP#SIMULATED#99101#2026-12-17', SK: 'LATEST' },
      })
    );
    await docClient.send(
      new DeleteCommand({
        TableName: 'FogMode',
        Key: { PK: 'SNAP#SIMULATED#99102#2026-12-17', SK: 'LATEST' },
      })
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
