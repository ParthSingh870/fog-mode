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

async function main(): Promise<void> {
  const tempTable = `FogMode_verify_sam_${Date.now()}_${randomUUID().slice(0, 6)}`;
  const { baseClient, docClient } = createDynamoClients({ endpoint: 'http://127.0.0.1:8000' });
  const repos = createDynamoRepos(docClient, tempTable);

  await ensureFogModeTable(baseClient, tempTable);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const etaA = new Date(nowMs - 2 * 60_000).toISOString(); // arrived 2m ago (observed)
  const etdB = new Date(nowMs + 42 * 60_000).toISOString(); // departs in 42m (predicted, +3m buffer -> gap 44m - 25m - 3m = 16m -> WATCH)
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
          scheduledDeparture: new Date(nowMs + 5 * 60_000).toISOString(),
          departure: { at: etdB, provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    ttl
  );

  const paramOverrides = [
    'FogModeProfile=demo',
    'FogModeProvider=simulated',
    'EnableLiveRailRadar=false',
    `TableName=${tempTable}`,
    'DynamoDbEndpoint=http://dynamodb-practice:8000',
    'AllowAwsCloud=false',
  ].join(' ');

  const proc = spawn(
    'sam',
    [
      'local',
      'start-api',
      '--skip-pull-image',
      '--docker-network',
      'sam-practice-network',
      '--warm-containers',
      'EAGER',
      '--port',
      '3000',
      '--parameter-overrides',
      `"${paramOverrides}"`,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    }
  );

  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });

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
        dataMode: 'SIMULATED',
      }),
    });
    if (postRes.status !== 201) {
      throw new Error(`SAM POST /journeys failed (${postRes.status}): ${await postRes.text()}`);
    }
    const created = (await postRes.json()) as { journeyId: string; token: string };
    const createdId = created.journeyId;

    const riskRes = await fetch(`http://127.0.0.1:3000/journeys/${createdId}/risk`);
    if (riskRes.status !== 200) {
      throw new Error(`SAM GET /risk failed (${riskRes.status}): ${await riskRes.text()}`);
    }
    const riskBody = (await riskRes.json()) as {
      evaluation: { level: string; naiveLevel?: string; dataLabel: string; availableMinutes?: number };
      explanation: { en: string };
    };

    const persistedOnHost = await repos.journeys.getById(createdId);
    if (
      !persistedOnHost ||
      riskBody.evaluation.level !== 'WATCH' ||
      riskBody.evaluation.dataLabel !== 'SIMULATED'
    ) {
      throw new Error(
        `Unexpected SAM verification state: persisted=${Boolean(persistedOnHost)}, eval=${JSON.stringify(riskBody.evaluation)}`
      );
    }

    // Seed one Phase 4A notification + check unauth rejection, authenticated GET /notifications, ACK & STOP
    await repos.notifications.claim({
      journeyId: createdId,
      level: 'WATCH',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:WATCH:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'SENT',
      channel: 'DASHBOARD',
      messageText: 'SAM Phase 4A verification notice',
      createdAt: nowIso,
      sentAt: nowIso,
      claimToken: 'internal-claim-token-must-be-redacted',
      retryCount: 0,
    });

    const unauthRes = await fetch(
      `http://127.0.0.1:3000/journeys/${createdId}/notifications?token=${created.token}`
    );
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 for query-string token, got ${unauthRes.status}`);
    }

    const notifRes = await fetch(`http://127.0.0.1:3000/journeys/${createdId}/notifications`, {
      headers: { authorization: `Bearer ${created.token}` },
    });
    if (notifRes.status !== 200) {
      throw new Error(`SAM GET /notifications failed (${notifRes.status}): ${await notifRes.text()}`);
    }
    const notifText = await notifRes.text();
    if (notifText.includes('internal-claim-token-must-be-redacted')) {
      throw new Error('Secret claimToken leaked in GET /notifications');
    }

    const ackRes = await fetch(`http://127.0.0.1:3000/journeys/${createdId}/acknowledge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-journey-token': created.token,
      },
      body: JSON.stringify({ notificationKey: 'ESCALATION:ep_1:WATCH:1' }),
    });
    if (ackRes.status !== 200) {
      throw new Error(`SAM POST /acknowledge failed (${ackRes.status}): ${await ackRes.text()}`);
    }
    const ackBody = (await ackRes.json()) as { ack: { ackedLevel: string; ackVersion: number } };
    const storedAck = await repos.ack.get(createdId);
    if (!storedAck || storedAck.ackedLevel !== 'WATCH') {
      throw new Error('Expected SK=ACK to persist in DynamoDB');
    }

    const stopRes = await fetch(`http://127.0.0.1:3000/journeys/${createdId}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
    });
    if (stopRes.status !== 200) {
      throw new Error(`SAM POST /stop failed (${stopRes.status}): ${await stopRes.text()}`);
    }
    const stopBody = (await stopRes.json()) as { status: string };
    if (stopBody.status !== 'STOPPED_BY_USER') {
      throw new Error(`Expected STOPPED_BY_USER, got ${stopBody.status}`);
    }

    console.log(
      JSON.stringify(
        {
          tableName: tempTable,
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
          unauthQueryTokenStatus: unauthRes.status,
          notificationsStatus: notifRes.status,
          ackStatus: ackRes.status,
          ackedLevel: ackBody.ack.ackedLevel,
          stopStatus: stopRes.status,
          finalJourneyStatus: stopBody.status,
        },
        null,
        2
      )
    );
  } finally {
    killTree(proc.pid);
    await baseClient.send(new DeleteTableCommand({ TableName: tempTable })).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
