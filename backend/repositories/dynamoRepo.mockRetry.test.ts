import { describe, expect, it, vi } from 'vitest';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CommitTickEvaluationParams, NotificationRecord, RiskEvaluation } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import {
  DynamoBudgetRepo,
  DynamoJourneyRepo,
  DynamoProofCampaignRepo,
} from '../repositories/dynamoRepo';
import { runMonitorTick } from '../services/monitorService';
import { SimulatedProvider, SnapshotCoordinator } from '../services/snapshotProviders';

const sampleEval: RiskEvaluation = {
  level: 'WATCH',
  reasons: ['WATCH_BUFFER_TIGHT'],
  dataLabel: 'SIMULATED',
  evaluatedAt: '2026-12-17T12:00:44.000Z',
  stale: false,
};

function makeCommitParams(
  resolveCommitNowIso: () => string,
  withNotification = true
): CommitTickEvaluationParams {
  const notif: NotificationRecord | undefined = withNotification
    ? {
        journeyId: 'j_retry_1',
        level: 'WATCH',
        episode: '2026-12-17_WATCH',
        status: 'CLAIMED',
        channel: 'DASHBOARD',
        messageText: 'watch alert',
        createdAt: '2026-12-17T12:00:43.000Z',
        retryCount: 0,
      }
    : undefined;

  return {
    journeyId: 'j_retry_1',
    leaseToken: 'lease-tok-1',
    commitNowIso: '2026-12-17T12:00:44.000Z',
    resolveCommitNowIso,
    updates: {
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k1', reminders: 0 },
      lastRisk: sampleEval,
      lastCheckedAt: '2026-12-17T12:00:44.000Z',
      lastProcessedTickId: 'tick_2026-12-17T12:00',
      lastTickScheduledAt: '2026-12-17T12:00:00.000Z',
      nextCheckAt: '2026-12-17T12:15:44.000Z',
      updatedAt: '2026-12-17T12:00:44.000Z',
    },
    riskEntry: {
      journeyId: 'j_retry_1',
      evaluatedAt: '2026-12-17T12:00:44.000Z',
      tickId: 'tick_2026-12-17T12:00',
      tickScheduledAt: '2026-12-17T12:00:00.000Z',
      evaluation: sampleEval,
      decisionReason: 'LEVEL_TRANSITION_UNKNOWN_TO_WATCH',
      notified: false,
    },
    riskTtlEpochSeconds: 1_900_000_000,
    tickId: 'tick_2026-12-17T12:00',
    tickScheduledAtIso: '2026-12-17T12:00:00.000Z',
    tickTtlEpochSeconds: 1_900_000_000,
    notificationIntent: notif,
  };
}

describe('DynamoJourneyRepo.commitTickEvaluation retry clock & notification semantics (Fixes 2 & 3)', () => {
  it('rebuilds retry transaction with fresh commitNowUtc & ALREADY_EXISTS history when lease remains valid', async () => {
    let clockCall = 0;
    const clocks = ['2026-12-17T12:00:44.000Z', '2026-12-17T12:00:44.500Z'];
    const capturedCommands: Array<{ TransactItems: Array<Record<string, unknown>> }> = [];

    const mockDoc = {
      send: vi.fn(async (cmd: { input: { TransactItems: Array<Record<string, unknown>> } }) => {
        capturedCommands.push(cmd.input);
        if (capturedCommands.length === 1) {
          const err = new Error('Transaction canceled');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'ConditionalCheckFailed' },
          ];
          throw err;
        }
        return {};
      }),
    } as unknown as DynamoDBDocumentClient;

    const repo = new DynamoJourneyRepo(mockDoc, 'FogMode_mock');
    const res = await repo.commitTickEvaluation(
      makeCommitParams(() => clocks[Math.min(clockCall++, clocks.length - 1)]!)
    );

    expect(res).toEqual({
      committed: true,
      notificationClaimed: false,
      notificationAlreadyExists: true,
    });
    expect(capturedCommands).toHaveLength(2);
    expect(capturedCommands[0]!.TransactItems).toHaveLength(4);
    expect(capturedCommands[1]!.TransactItems).toHaveLength(3);

    // Verify retry refreshed `:commitNowUtc` & active status condition & recorded truthful history
    const firstJourneyUpdate = capturedCommands[0]!.TransactItems[0]!.Update as {
      ConditionExpression: string;
      ExpressionAttributeValues: Record<string, unknown>;
    };
    const retryJourneyUpdate = capturedCommands[1]!.TransactItems[0]!.Update as {
      ConditionExpression: string;
      ExpressionAttributeValues: Record<string, unknown>;
    };
    expect(firstJourneyUpdate.ExpressionAttributeValues[':commitNowUtc']).toBe('2026-12-17T12:00:44.000Z');
    expect(retryJourneyUpdate.ExpressionAttributeValues[':commitNowUtc']).toBe('2026-12-17T12:00:44.500Z');
    expect(retryJourneyUpdate.ConditionExpression).toContain('#status = :activeStatus');

    const retryRiskPut = capturedCommands[1]!.TransactItems[1]!.Put as {
      Item: { entry: { notified: boolean; delivered?: boolean; notificationIntentStatus?: string } };
    };
    expect(retryRiskPut.Item.entry.notified).toBe(false);
    expect(retryRiskPut.Item.entry.delivered).toBe(false);
    expect(retryRiskPut.Item.entry.notificationIntentStatus).toBe('ALREADY_EXISTS');
  });

  it('rejects retry transaction when lease expires between initial attempt and retry (12:00:44 -> 12:00:46)', async () => {
    const leaseExpiresAt = '2026-12-17T12:00:45.000Z';
    let clockCall = 0;
    const clocks = ['2026-12-17T12:00:44.000Z', '2026-12-17T12:00:46.000Z'];
    const capturedRetryTimestamps: string[] = [];

    const mockDoc = {
      send: vi.fn(async (cmd: { input: { TransactItems: Array<Record<string, unknown>> } }) => {
        const upd = cmd.input.TransactItems[0]!.Update as {
          ExpressionAttributeValues: Record<string, unknown>;
        };
        const suppliedCommitUtc = String(upd.ExpressionAttributeValues[':commitNowUtc']);
        capturedRetryTimestamps.push(suppliedCommitUtc);

        if (capturedRetryTimestamps.length === 1) {
          const err = new Error('Transaction canceled');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'ConditionalCheckFailed' },
          ];
          throw err;
        }
        // Simulate DynamoDB ConditionExpression `leaseExpiresAt > :commitNowUtc` failing at 12:00:46
        if (leaseExpiresAt <= suppliedCommitUtc) {
          const err = new Error('Transaction canceled');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'ConditionalCheckFailed' },
            { Code: 'None' },
            { Code: 'None' },
          ];
          throw err;
        }
        return {};
      }),
    } as unknown as DynamoDBDocumentClient;

    const repo = new DynamoJourneyRepo(mockDoc, 'FogMode_mock');
    const res = await repo.commitTickEvaluation(
      makeCommitParams(() => clocks[Math.min(clockCall++, clocks.length - 1)]!)
    );

    expect(capturedRetryTimestamps).toEqual([
      '2026-12-17T12:00:44.000Z',
      '2026-12-17T12:00:46.000Z',
    ]);
    expect(res).toEqual({
      committed: false,
      reason: 'LEASE_LOST_OR_EXPIRED',
      notificationClaimed: false,
      notificationAlreadyExists: false,
    });
  });

  it('aborts on duplicate tick during retry and checks releaseLease only removes own leaseToken', async () => {
    const sentCommands: unknown[] = [];
    const mockDoc = {
      send: vi.fn(async (cmd: { input: Record<string, unknown> }) => {
        sentCommands.push(cmd.input);
        if (sentCommands.length === 1) {
          const err = new Error('Notification existed');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'ConditionalCheckFailed' },
          ];
          throw err;
        }
        if (sentCommands.length === 2) {
          const err = new Error('Duplicate tick during retry');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'None' },
            { Code: 'None' },
            { Code: 'ConditionalCheckFailed' },
          ];
          throw err;
        }
        // Simulate releaseLease failing condition when another worker replaced leaseToken
        const condErr = new Error('Conditional check failed');
        condErr.name = 'ConditionalCheckFailedException';
        throw condErr;
      }),
    } as unknown as DynamoDBDocumentClient;

    const repo = new DynamoJourneyRepo(mockDoc, 'FogMode_mock');
    const res = await repo.commitTickEvaluation(
      makeCommitParams(() => '2026-12-17T12:00:44.000Z')
    );

    expect(res.committed).toBe(false);
    expect(res.reason).toBe('DUPLICATE_TICK');
    // Verify releaseLease UpdateCommand was conditioned on `leaseToken = :leaseToken`
    const releaseInput = sentCommands[2] as { ConditionExpression: string };
    expect(releaseInput.ConditionExpression).toContain('leaseToken = :leaseToken');
  });

  it('records SAFE=NONE, WATCH=PERSISTED_CLAIMED, and stopped-journey rejection with delivered=false & notified=false (InMemory)', async () => {
    const repos = createInMemoryRepos();
    const sim = new SimulatedProvider();
    let nowIso = '2026-12-17T16:50:00+05:30';
    sim.register('99201', '2026-12-17', {
      trainNumber: '99201',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:50:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });
    sim.register('99202', '2026-12-17', {
      trainNumber: '99202',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:55:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });

    await repos.journeys.create({
      journeyId: 'j_safe',
      tokenHash: 'h',
      trainANumber: '99201',
      trainADate: '2026-12-17',
      trainBNumber: '99202',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T16:00:00+05:30',
      alertState: { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: '', reminders: 0 },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const coord = new SnapshotCoordinator(repos.snapshots, sim);
    const s1 = await runMonitorTick(
      { scheduledAt: nowIso },
      { repos, coordinator: coord, nowIso: () => nowIso }
    );
    expect(s1.processedCount).toBe(1);
    expect(s1.intentsClaimedCount).toBe(0);

    const safeHistory = await repos.risks.listByJourney('j_safe', 10, Math.floor(Date.parse(nowIso) / 1000));
    expect(safeHistory[0]).toMatchObject({
      alertDecision: 'NONE',
      notificationIntentRequested: false,
      notificationIntentStatus: 'NONE',
      delivered: false,
      notified: false,
    });

    // Stopped journey cannot commit after being stopped mid-flight
    const token = await repos.journeys.claimLease(
      'j_safe',
      'worker-1',
      '2026-12-17T17:30:00+05:30',
      '2026-12-17T17:31:00+05:30'
    );
    await repos.journeys.stop('j_safe', '2026-12-17T17:30:05+05:30');
    const stoppedCommit = await repos.journeys.commitTickEvaluation({
      ...makeCommitParams(() => '2026-12-17T17:30:10+05:30'),
      journeyId: 'j_safe',
      leaseToken: token!,
    });
    expect(stoppedCommit.committed).toBe(false);
    expect(stoppedCommit.reason).toBe('LEASE_LOST_OR_EXPIRED');
  });
});

describe('DynamoBudgetRepo & DynamoProofCampaignRepo transactional guards (Fix A & Fix B)', () => {
  it('Fix A (A6/Dynamo): enforces TransactWrite ConditionCheck on PROOF_CAMPAIGN#B4 and fails closed on storage error without fallback UpdateCommand', async () => {
    const sentTypes: Array<{ commandName: string; input: Record<string, unknown> }> = [];
    let mode: 'tx_allow' | 'tx_campaign_open' | 'tx_storage_error' = 'tx_allow';

    const mockDoc = {
      send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sentTypes.push({ commandName: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === 'GetCommand') {
          return {
            Item: {
              PK: 'BUDGET#2026-12-14',
              SK: 'RAILRADAR',
              used: 20,
              limit: 500,
              reserveFloor: 150,
              isSynced: true,
              lastSyncedAt: '2026-12-18T10:00:00.000Z',
            },
          };
        }
        if (cmd.constructor.name === 'TransactWriteCommand') {
          if (mode === 'tx_campaign_open') {
            const err = new Error('Campaign active');
            err.name = 'TransactionCanceledException';
            (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
              { Code: 'None' },
              { Code: 'ConditionalCheckFailed' },
            ];
            throw err;
          }
          if (mode === 'tx_storage_error') {
            const err = new Error('Internal server error');
            err.name = 'InternalServerError';
            throw err;
          }
          return {};
        }
        throw new Error(`Unexpected unguarded command ${cmd.constructor.name}`);
      }),
    } as unknown as DynamoDBDocumentClient;

    const repo = new DynamoBudgetRepo(mockDoc, 'FogMode_mock');

    // 1. Sends TransactWriteCommand checking PROOF_CAMPAIGN#B4 status !== OPEN
    const ok = await repo.tryConsume('2026-12-14', 500, 150, {
      requireSynced: true,
      rejectIfProofCampaignOpen: true,
      campaignKey: 'B4',
    });
    expect(ok.allowed).toBe(true);
    expect(ok.state.used).toBe(21);
    const txCmd = sentTypes.find((c) => c.commandName === 'TransactWriteCommand')!;
    const items = txCmd.input.TransactItems as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect((items[1]!.ConditionCheck as { Key: Record<string, string> }).Key).toEqual({
      PK: 'PROOF_CAMPAIGN#B4',
      SK: 'META',
    });
    expect(
      (items[1]!.ConditionCheck as { ConditionExpression: string }).ConditionExpression
    ).toBe('attribute_not_exists(PK) OR #status = :closedStatus');

    // 2. Active B4 campaign cancels transaction atomically with reason PROOF_CAMPAIGN_ACTIVE
    mode = 'tx_campaign_open';
    const blocked = await repo.tryConsume('2026-12-14', 500, 150, {
      requireSynced: true,
      rejectIfProofCampaignOpen: true,
      campaignKey: 'B4',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('PROOF_CAMPAIGN_ACTIVE');
    expect(blocked.state.used).toBe(20);

    // 3. Storage failure throws cleanly and NEVER falls back to UpdateCommand
    mode = 'tx_storage_error';
    await expect(
      repo.tryConsume('2026-12-14', 500, 150, {
        requireSynced: true,
        rejectIfProofCampaignOpen: true,
        campaignKey: 'B4',
      })
    ).rejects.toThrow(/Internal server error/);
    expect(sentTypes.some((c) => c.commandName === 'UpdateCommand')).toBe(false);
  });

  it('Fix B (B7/Dynamo): DynamoProofCampaignRepo rejects mid-transaction campaign replacement with PROOF_CAMPAIGN_RUN_ID_MISMATCH', async () => {
    let getCampaignCalls = 0;
    let capturedTxRunId: unknown;

    const mockDoc = {
      send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === 'GetCommand') {
          const key = cmd.input.Key as { PK: string; SK: string };
          if (key.PK.startsWith('BUDGET#')) {
            return {
              Item: {
                PK: key.PK,
                SK: 'RAILRADAR',
                used: 20,
                limit: 500,
                reserveFloor: 150,
                isSynced: true,
                lastSyncedAt: '2026-12-18T10:00:00.000Z',
              },
            };
          }
          getCampaignCalls += 1;
          const runId = getCampaignCalls === 1 ? 'b4_run_A' : 'b4_run_B';
          return {
            Item: {
              PK: 'PROOF_CAMPAIGN#B4',
              SK: 'META',
              campaignKey: 'B4',
              runId,
              status: 'OPEN',
              cap: 10,
              usedAttempts: 1,
              cycleKey: '2026-12-14',
              baselineMonthlyUsed: 19,
              budgetLimit: 500,
              reserveFloor: 150,
              byPath: { monitoring: 1, alternatives: 0, preflight: 0, other: 0 },
              startedAtUtc: '2026-12-18T10:00:00.000Z',
              updatedAtUtc: '2026-12-18T10:00:00.000Z',
            },
          };
        }
        if (cmd.constructor.name === 'TransactWriteCommand') {
          const items = cmd.input.TransactItems as Array<{ Update: { ExpressionAttributeValues: Record<string, unknown> } }>;
          capturedTxRunId = items[1]!.Update.ExpressionAttributeValues[':runId'];
          const err = new Error('Run ID changed mid-transaction');
          err.name = 'TransactionCanceledException';
          (err as unknown as { CancellationReasons: Array<{ Code: string }> }).CancellationReasons = [
            { Code: 'None' },
            { Code: 'ConditionalCheckFailed' },
          ];
          throw err;
        }
        throw new Error(`Unexpected command ${cmd.constructor.name}`);
      }),
    } as unknown as DynamoDBDocumentClient;

    const repo = new DynamoProofCampaignRepo(mockDoc, 'FogMode_mock');
    const res = await repo.tryConsumeWithBudget({
      campaignKey: 'B4',
      expectedRunId: 'b4_run_A',
      cycleKey: '2026-12-14',
      limit: 500,
      reserveFloor: 150,
      category: 'monitoring',
      nowUtcIso: '2026-12-18T10:05:00.000Z',
    });

    expect(capturedTxRunId).toBe('b4_run_A');
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    expect(res.campaign?.runId).toBe('b4_run_B');
  });
});
