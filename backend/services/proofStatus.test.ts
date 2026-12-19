import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectProofStatus, PROOF_STATUS_EXIT_CODES } from './proofStatus';
import { writeProofMetadataFile } from './proofCampaign';
import { evaluateStatusExitCode, parseProofStatusArgs } from '../../scripts/proof-status';

const tempDirs: string[] = [];

function createTempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'fogmode-status-test-'));
  tempDirs.push(d);
  return d;
}

function makeHealthyGitignore(dir: string): string {
  const p = path.join(dir, '.gitignore');
  writeFileSync(p, '.env\nbackend/samples/private/\ndocs/ROADMAP.md\n', 'utf8');
  return p;
}

function makeBaseBudget(overrides: Record<string, unknown> = {}) {
  return {
    cycleKey: '2026-12-14',
    used: 58,
    internalUsed: 58,
    limit: 500,
    providerLimit: 500,
    reserveFloor: 150,
    effectiveLimit: 350,
    remaining: 292,
    usableRemaining: 292,
    lastSyncedAt: '2026-12-18T10:00:00.000Z',
    isSynced: true,
    ...overrides,
  };
}

function makeBaseCampaign(overrides: Record<string, unknown> = {}) {
  return {
    campaignKey: 'B4',
    runId: 'b4_20261218T100000Z_abc123',
    status: 'OPEN' as const,
    cap: 40,
    usedAttempts: 4,
    cycleKey: '2026-12-14',
    baselineMonthlyUsed: 58,
    budgetLimit: 500,
    reserveFloor: 150,
    byPath: { preflight: 2, monitoring: 2, alternatives: 0, other: 0 },
    startedAtUtc: '2026-12-18T10:00:00.000Z',
    updatedAtUtc: '2026-12-18T10:05:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('proof:status read-only infrastructure & readiness checker (Task 3)', () => {
  it('reports OFFLINE_READY (exit 2) when DynamoDB and LocalStack are unreachable cleanly without unsafe endpoints', async () => {
    const dir = createTempDir();
    const report = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:00:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: path.join(dir, 'live-proof-run.json'),
      env: { FOGMODE_PROFILE: 'demo' },
      dynamoProbe: async () => ({
        reachable: false,
        tableExists: false,
        primaryKeyValid: false,
        gsi1Valid: false,
        ttlEnabled: false,
        error: 'ECONNREFUSED 127.0.0.1:8000',
      }),
      localstackProbe: async () => ({
        reachable: false,
        scheduler: { name: 'fog-monitor-1m', exists: false, state: 'UNREACHABLE' },
        mainQueue: { name: 'fog-monitor', exists: false, hasRedrivePolicy: false },
        dlq: { name: 'fog-monitor-dlq', exists: false },
        error: 'ECONNREFUSED 127.0.0.1:4566',
      }),
    });

    expect(report.readiness).toBe('OFFLINE_READY');
    expect(report.exitCode).toBe(PROOF_STATUS_EXIT_CODES.INFRASTRUCTURE_INCOMPLETE);
    expect(report.safetyErrors).toEqual([]);
    expect(report.missingInfrastructure.length).toBeGreaterThanOrEqual(2);
  });

  it('reports OFFLINE_READY (exit 2) with exact remediation commands when table, budget sync, or SQS queues are missing', async () => {
    const dir = createTempDir();
    const report = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:00:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: path.join(dir, 'live-proof-run.json'),
      env: { FOGMODE_PROFILE: 'aws-local' },
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: false,
        primaryKeyValid: false,
        gsi1Valid: false,
        ttlEnabled: false,
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: false, state: 'MISSING' },
        mainQueue: { name: 'fog-monitor', exists: false, hasRedrivePolicy: false },
        dlq: { name: 'fog-monitor-dlq', exists: false },
      }),
    });

    expect(report.readiness).toBe('OFFLINE_READY');
    expect(report.exitCode).toBe(PROOF_STATUS_EXIT_CODES.INFRASTRUCTURE_INCOMPLETE);
    expect(report.remediationCommands).toContain('npm run ddb:bootstrap');
    expect(report.remediationCommands).toContain('npm run aws:bootstrap');

    // Table present, but budget unsynced
    const unsyncedReport = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:00:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: path.join(dir, 'live-proof-run.json'),
      env: { FOGMODE_PROFILE: 'aws-local' },
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ isSynced: false }),
        campaign: null,
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'DISABLED' },
        mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 23, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
      }),
    });
    expect(unsyncedReport.readiness).toBe('OFFLINE_READY');
    expect(unsyncedReport.remediationCommands.some((c) => c.includes('budget:sync'))).toBe(true);
  });

  it('reports INFRASTRUCTURE_READY (exit 0) when local infra & synced budget are ready while live opt-in/campaign are inactive', async () => {
    const dir = createTempDir();
    const report = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:00:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: path.join(dir, 'live-proof-run.json'),
      env: {
        FOGMODE_PROFILE: 'aws-local',
        FOGMODE_ENABLE_LIVE_RAILRADAR: 'false',
      },
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget(),
        campaign: null,
        watchdog: { consecutiveErrors: 0, activeDueCount: 0 },
        telegramPoller: { nextOffset: 100, leaseActive: false },
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'DISABLED', scheduleExpression: 'rate(1 minute)' },
        mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 23, inFlightDepth: 0, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
      }),
    });

    expect(report.readiness).toBe('INFRASTRUCTURE_READY');
    expect(report.exitCode).toBe(PROOF_STATUS_EXIT_CODES.OK);
    expect(report.general.railRadarKeyPresent).toBe(false);
    expect(report.general.telegramBotTokenPresent).toBe(false);
    expect(report.localstack.mainQueue.visibleDepth).toBe(23);
    expect(evaluateStatusExitCode(report.exitCode, report.readiness, 'LIVE_READY')).toBe(
      PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE
    );
  });

  it('reports LIVE_READY (scheduler DISABLED) and MONITORING_ACTIVE (scheduler ENABLED) without exposing secrets in JSON', async () => {
    const dir = createTempDir();
    const metaPath = path.join(dir, 'live-proof-run.json');
    const campaign = makeBaseCampaign();
    writeProofMetadataFile(
      {
        campaignKey: 'B4',
        runId: campaign.runId,
        status: 'OPEN',
        cap: 40,
        cycleKey: '2026-12-14',
        baselineMonthlyUsed: 58,
        tableName: 'FogMode',
        startedAtUtc: campaign.startedAtUtc,
      },
      metaPath
    );

    const fakeKey = 'SECRET_RR_SHOULD_NOT_LEAK_XYZ';
    const fakeTg = '111111:SECRET_TG_SHOULD_NOT_LEAK';
    const sharedEnv = {
      FOGMODE_PROFILE: 'aws-local',
      FOGMODE_PROVIDER: 'live',
      FOGMODE_ENABLE_LIVE_RAILRADAR: 'true',
      FOGMODE_B4_PROOF: 'true',
      FOGMODE_B4_PROOF_RUN_ID: campaign.runId,
      RAILRADAR_API_KEY: fakeKey,
      TELEGRAM_BOT_TOKEN: fakeTg,
      TELEGRAM_BOT_USERNAME: 'FogModeAlertsBot',
    };

    const liveReady = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: metaPath,
      env: sharedEnv,
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ used: 62, remaining: 288, usableRemaining: 288 }),
        campaign,
        watchdog: { consecutiveErrors: 0, activeDueCount: 1 },
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'DISABLED' },
        mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 0, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
      }),
    });

    expect(liveReady.readiness).toBe('LIVE_READY');
    expect(liveReady.exitCode).toBe(PROOF_STATUS_EXIT_CODES.OK);
    expect(liveReady.dynamodb.proofCampaign?.remainingAttempts).toBe(36);
    expect(liveReady.general.railRadarKeyPresent).toBe(true);
    expect(liveReady.general.telegramBotTokenPresent).toBe(true);
    const serialized = JSON.stringify(liveReady);
    expect(serialized).not.toContain(fakeKey);
    expect(serialized).not.toContain(fakeTg);

    const activeReport = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:06:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: metaPath,
      env: sharedEnv,
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ used: 62, remaining: 288, usableRemaining: 288 }),
        campaign,
        watchdog: {
          consecutiveErrors: 0,
          activeDueCount: 1,
          lastWorkerHeartbeatAt: '2026-12-18T10:05:30.000Z',
          lastTickReceivedAt: '2026-12-18T10:05:25.000Z',
          lastSuccessfulProcessAt: '2026-12-18T10:05:30.000Z',
        },
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'ENABLED' },
        mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 0, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
      }),
    });

    expect(activeReport.readiness).toBe('MONITORING_ACTIVE');
    expect(activeReport.workerActivityVerified).toBe(true);
    expect(activeReport.scheduledMonitoringConfigured).toBe(true);
    expect(activeReport.exitCode).toBe(PROOF_STATUS_EXIT_CODES.OK);
  });

  it('fails closed with exit 1 on safety violations (non-local endpoints, missing gitignore rules, metadata mismatch, reserve/cap breach)', async () => {
    const dir = createTempDir();
    const badGitignore = path.join(dir, '.gitignore');
    writeFileSync(badGitignore, 'node_modules/\n', 'utf8');
    const metaPath = path.join(dir, 'live-proof-run.json');
    const campaign = makeBaseCampaign({ cap: 40, usedAttempts: 40 });
    writeProofMetadataFile(
      {
        campaignKey: 'B4',
        runId: 'different_run_id',
        status: 'OPEN',
        cap: 40,
        cycleKey: '2026-12-14',
        baselineMonthlyUsed: 58,
        tableName: 'FogMode',
        startedAtUtc: campaign.startedAtUtc,
      },
      metaPath
    );

    const safetyReport = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath: badGitignore,
      metadataPath: metaPath,
      ddbEndpoint: 'https://dynamodb.ap-south-1.amazonaws.com',
      localstackEndpoint: 'https://sqs.ap-south-1.amazonaws.com',
      env: {
        FOGMODE_ENABLE_LIVE_RAILRADAR: 'true',
      },
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ reserveFloor: 50, usableRemaining: 0 }),
        campaign,
      }),
    });

    expect(safetyReport.exitCode).toBe(PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE);
    expect(safetyReport.safetyErrors.some((e) => e.includes('UNSAFE_DYNAMO_ENDPOINT'))).toBe(true);
    expect(safetyReport.safetyErrors.some((e) => e.includes('UNSAFE_LOCALSTACK_ENDPOINT'))).toBe(true);
    expect(safetyReport.safetyErrors.some((e) => e.includes('GITIGNORE_EXCLUSION_MISSING'))).toBe(true);

    // Metadata mismatch + exhausted cap check with safe local probes
    const localSafety = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath: makeHealthyGitignore(dir),
      metadataPath: metaPath,
      env: { FOGMODE_ENABLE_LIVE_RAILRADAR: 'true' },
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ reserveFloor: 100, usableRemaining: 0 }),
        campaign,
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'ENABLED' },
        mainQueue: { name: 'fog-monitor', exists: true, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true },
      }),
    });
    expect(localSafety.exitCode).toBe(PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE);
    expect(localSafety.safetyErrors.some((e) => e.includes('PROOF_METADATA_MISMATCH'))).toBe(true);
    expect(localSafety.safetyErrors.some((e) => e.includes('PROOF_CAMPAIGN_CAP_REACHED'))).toBe(true);
    expect(localSafety.safetyErrors.some((e) => e.includes('BUDGET_RESERVE_BELOW_MIN'))).toBe(true);

    expect(parseProofStatusArgs(['--json', '--require', 'LIVE_READY'])).toEqual({
      json: true,
      tableName: undefined,
      requireState: 'LIVE_READY',
    });
  });

  it('Fix D: refuses LIVE_READY when metadata is missing, env flags/profile/storage/provider/runId are incomplete, or campaign is exhausted, and refuses MONITORING_ACTIVE without verified worker activity', async () => {
    const dir = createTempDir();
    const metaPath = path.join(dir, 'live-proof-run.json');
    const campaign = makeBaseCampaign({ cap: 40, usedAttempts: 4 });
    const gitignorePath = makeHealthyGitignore(dir);
    const fullLiveEnv = {
      FOGMODE_PROFILE: 'aws-local',
      FOGMODE_STORAGE: 'dynamodb',
      FOGMODE_PROVIDER: 'live',
      FOGMODE_ENABLE_LIVE_RAILRADAR: 'true',
      FOGMODE_B4_PROOF: 'true',
      FOGMODE_B4_PROOF_RUN_ID: campaign.runId,
      RAILRADAR_API_KEY: 'FAKE_KEY_FOR_STATUS_TEST',
      TELEGRAM_BOT_TOKEN: '111111:FAKE_TG_STATUS_TEST',
      TELEGRAM_BOT_USERNAME: 'FogModeAlertsBot',
    };
    const healthyLocalstackDisabled = async () => ({
      reachable: true,
      scheduler: { name: 'fog-monitor-1m', exists: true, state: 'DISABLED' as const },
      mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 0, hasRedrivePolicy: true },
      dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
    });
    const healthyDynamoOpen = async () => ({
      reachable: true,
      tableExists: true,
      tableStatus: 'ACTIVE',
      primaryKeyValid: true,
      gsi1Valid: true,
      ttlEnabled: true,
      budget: makeBaseBudget({ used: 62, remaining: 288, usableRemaining: 288 }),
      campaign,
    });

    // D1: DB OPEN + local metadata ABSENT -> consistentWithMetadata MUST be false, NOT LIVE_READY
    const missingMeta = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: path.join(dir, 'missing-live-proof-run.json'),
      env: fullLiveEnv,
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(missingMeta.dynamodb.proofCampaign?.consistentWithMetadata).toBe(false);
    expect(missingMeta.readiness).not.toBe('LIVE_READY');
    expect(missingMeta.safetyErrors.some((e) => e.includes('PROOF_METADATA_MISSING'))).toBe(true);

    // Write matching valid metadata for subsequent gates
    writeProofMetadataFile(
      {
        campaignKey: 'B4',
        runId: campaign.runId,
        status: 'OPEN',
        cap: 40,
        cycleKey: '2026-12-14',
        baselineMonthlyUsed: 58,
        tableName: 'FogMode',
        startedAtUtc: campaign.startedAtUtc,
      },
      metaPath
    );

    // D2: FOGMODE_PROVIDER=simulated -> blocked from LIVE_READY
    const simProvider = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: { ...fullLiveEnv, FOGMODE_PROVIDER: 'simulated' },
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(simProvider.readiness).not.toBe('LIVE_READY');
    expect(simProvider.liveBlockers.some((b) => b.includes('FOGMODE_PROVIDER'))).toBe(true);

    // D3: FOGMODE_PROFILE=demo -> blocked from LIVE_READY
    const demoProfile = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: { ...fullLiveEnv, FOGMODE_PROFILE: 'demo' },
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(demoProfile.readiness).not.toBe('LIVE_READY');
    expect(demoProfile.liveBlockers.some((b) => b.includes('FOGMODE_PROFILE'))).toBe(true);

    // D4: FOGMODE_B4_PROOF missing -> blocked from LIVE_READY
    const missingProofFlag = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: { ...fullLiveEnv, FOGMODE_B4_PROOF: 'false' },
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(missingProofFlag.readiness).not.toBe('LIVE_READY');
    expect(missingProofFlag.liveBlockers.some((b) => b.includes('FOGMODE_B4_PROOF'))).toBe(true);

    // D5: FOGMODE_B4_PROOF_RUN_ID mismatch -> blocked from LIVE_READY
    const mismatchRunId = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: { ...fullLiveEnv, FOGMODE_B4_PROOF_RUN_ID: 'wrong_run_id' },
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(mismatchRunId.readiness).not.toBe('LIVE_READY');
    expect(mismatchRunId.liveBlockers.some((b) => b.includes('FOGMODE_B4_PROOF_RUN_ID'))).toBe(true);

    // D6: FOGMODE_STORAGE=memory -> blocked from LIVE_READY
    const memoryStorage = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: { ...fullLiveEnv, FOGMODE_STORAGE: 'memory' },
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(memoryStorage.readiness).not.toBe('LIVE_READY');
    expect(memoryStorage.liveBlockers.some((b) => b.includes('FOGMODE_STORAGE'))).toBe(true);

    // D7: Exhausted campaign (40/40) -> effectiveAllowance=0 and NOT LIVE_READY
    const exhaustedCampaign = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: fullLiveEnv,
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ used: 98, remaining: 252, usableRemaining: 252 }),
        campaign: makeBaseCampaign({ cap: 40, usedAttempts: 40 }),
      }),
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(exhaustedCampaign.readiness).not.toBe('LIVE_READY');
    expect(exhaustedCampaign.dynamodb.proofCampaign?.effectiveAllowance).toBe(0);

    // D8: Complete valid live config with scheduler=DISABLED -> LIVE_READY + explicit verificationSources
    const validLive = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: fullLiveEnv,
      dynamoProbe: healthyDynamoOpen,
      localstackProbe: healthyLocalstackDisabled,
    });
    expect(validLive.readiness).toBe('LIVE_READY');
    expect(validLive.dynamodb.proofCampaign?.effectiveAllowance).toBe(36);
    expect(validLive.liveBlockers).toEqual([]);
    expect(validLive.verificationSources.inferredFromEnvironment.length).toBeGreaterThan(0);
    expect(validLive.verificationSources.probedFromInfrastructure.length).toBeGreaterThan(0);

    // D9: scheduler=ENABLED WITHOUT recent worker heartbeat -> LIVE_READY (NOT MONITORING_ACTIVE!)
    const enabledNoWorker = await inspectProofStatus({
      now: () => new Date('2026-12-18T10:05:00.000Z'),
      gitignorePath,
      metadataPath: metaPath,
      env: fullLiveEnv,
      dynamoProbe: async () => ({
        reachable: true,
        tableExists: true,
        tableStatus: 'ACTIVE',
        primaryKeyValid: true,
        gsi1Valid: true,
        ttlEnabled: true,
        budget: makeBaseBudget({ used: 62, remaining: 288, usableRemaining: 288 }),
        campaign,
        // Stale heartbeat (10 minutes old > 180s stall threshold) and no active worker proof
        watchdog: {
          consecutiveErrors: 0,
          activeDueCount: 1,
          lastWorkerHeartbeatAt: '2026-12-18T09:50:00.000Z',
          lastTickReceivedAt: '2026-12-18T09:50:00.000Z',
        },
      }),
      localstackProbe: async () => ({
        reachable: true,
        scheduler: { name: 'fog-monitor-1m', exists: true, state: 'ENABLED' },
        mainQueue: { name: 'fog-monitor', exists: true, visibleDepth: 0, hasRedrivePolicy: true },
        dlq: { name: 'fog-monitor-dlq', exists: true, visibleDepth: 0 },
      }),
    });
    expect(enabledNoWorker.scheduledMonitoringConfigured).toBe(true);
    expect(enabledNoWorker.workerActivityVerified).toBe(false);
    expect(enabledNoWorker.readiness).toBe('LIVE_READY');
    expect(enabledNoWorker.readiness).not.toBe('MONITORING_ACTIVE');
  });
});
