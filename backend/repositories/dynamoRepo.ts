import { randomUUID } from 'node:crypto';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ENGINE_CONFIG } from '../../shared/engine/config';
import {
  B4_PROOF_MAX_CAP,
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type AckRecord,
  type AckRepo,
  type AlertState,
  type AlternativesCacheEntry,
  type AlternativesCacheRepo,
  type AlternativesCooldownClaimResult,
  type BudgetRepo,
  type BudgetState,
  type CommitTickEvaluationParams,
  type CommitTickEvaluationResult,
  type DashboardNotificationRecord,
  type DataLabel,
  type Journey,
  type JourneyRepo,
  type JourneyStatus,
  type NotificationRecord,
  type NotificationRepo,
  type ProofCampaignRecord,
  type ProofCampaignRepo,
  type ProofRequestCategory,
  type RiskEvaluation,
  type RiskHistoryEntry,
  type RiskHistoryPage,
  type RiskLevel,
  type RiskRepo,
  type SnapshotRepo,
  type TelegramBindingConsumeResult,
  type TelegramPollerFencing,
  type TelegramPollerLease,
  type TelegramRepo,
  type TelegramUpdateClaimResult,
  type TickDedupeRepo,
  type TrainSnapshot,
  type WatchdogRepo,
  type WatchdogState,
} from '../../shared/types';
import type { RepoBundle } from './inMemoryRepo';
import { PollerLeaseLostError, toUtcIso } from './timeUtils';
import { decodeRiskCursor, encodeRiskCursor, isRejectedHistoryEntry } from './riskHistoryFilter';
import {
  resolveCampaignReopenCounters,
  validatePersistedCampaignRecord,
} from '../services/proofCampaign';

function isConditionalFailure(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}

function getTransactionCancellationReasons(err: unknown): string[] | null {
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'TransactionCanceledException'
  ) {
    const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
    if (Array.isArray(reasons)) {
      return reasons.map((r) => r?.Code ?? 'None');
    }
    return [];
  }
  return null;
}

function journeyPk(journeyId: string): string {
  return `JOURNEY#${journeyId.trim()}`;
}

function stripJourneyKeys(item: Record<string, unknown>): Journey {
  const { PK: _pk, SK: _sk, gsi1pk: _g1, gsi1sk: _g2, entityType: _et, ...rest } = item;
  return rest as unknown as Journey;
}

function encodeCursor(key: Record<string, unknown> | undefined): string | undefined {
  if (!key) return undefined;
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function buildBudgetState(params: {
  cycleKey: string;
  used: number;
  limit: number;
  reserveFloor: number;
  lastSyncedAt?: string;
  isSynced: boolean;
}): BudgetState {
  const effectiveLimit = Math.max(0, params.limit - params.reserveFloor);
  const usableRemaining = Math.max(0, effectiveLimit - params.used);
  return {
    cycleKey: params.cycleKey,
    used: params.used,
    internalUsed: params.used,
    limit: params.limit,
    providerLimit: params.limit,
    reserveFloor: params.reserveFloor,
    effectiveLimit,
    remaining: usableRemaining,
    usableRemaining,
    lastSyncedAt: params.lastSyncedAt,
    isSynced: params.isSynced,
  };
}

function stripNotificationKeys(item: Record<string, unknown>): NotificationRecord {
  const {
    PK: _pk,
    SK: _sk,
    entityType: _et,
    gsi1pk: _g1,
    gsi1sk: _g2,
    ...rest
  } = item;
  return rest as unknown as NotificationRecord;
}

const LEVEL_RANK: Record<RiskLevel, number> = {
  UNKNOWN: -1,
  SAFE: 0,
  WATCH: 1,
  AT_RISK: 2,
  CRITICAL: 3,
  MISSED: 4,
};

function parseEpisodeOrder(episodeId?: string): number {
  if (!episodeId) return 0;
  const m = /^ep_(\d+)$/.exec(episodeId.trim());
  return m ? Number(m[1]) : 0;
}

export class DynamoAckRepo implements AckRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async get(journeyId: string): Promise<AckRecord | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: 'ACK' },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return null;
    const { PK: _pk, SK: _sk, entityType: _et, ...rest } = res.Item as Record<string, unknown>;
    return rest as unknown as AckRecord;
  }

  async putAck(params: {
    journeyId: string;
    ackedLevel: RiskLevel;
    ackedEpisodeId?: string;
    ackedNotificationKey?: string;
    ackedAtIso: string;
  }): Promise<{ ack: AckRecord; updated: boolean; reason?: string }> {
    const cleanId = params.journeyId.trim();
    const updatedUtc = toUtcIso(params.ackedAtIso);

    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await this.get(cleanId);
      if (!existing) {
        const record: AckRecord = {
          journeyId: cleanId,
          ackedLevel: params.ackedLevel,
          ackedEpisodeId: params.ackedEpisodeId,
          ackedNotificationKey: params.ackedNotificationKey,
          ackedAt: params.ackedAtIso,
          ackVersion: 1,
          updatedAt: updatedUtc,
        };
        try {
          await this.doc.send(
            new PutCommand({
              TableName: this.tableName,
              Item: {
                PK: journeyPk(cleanId),
                SK: 'ACK',
                entityType: 'ACK',
                ...record,
              },
              ConditionExpression: 'attribute_not_exists(PK)',
            })
          );
          return { ack: record, updated: true };
        } catch (err) {
          if (isConditionalFailure(err)) continue;
          throw err;
        }
      }

      const existingEp = parseEpisodeOrder(existing.ackedEpisodeId);
      const incomingEp = parseEpisodeOrder(params.ackedEpisodeId);
      if (existingEp > 0 && incomingEp > 0 && incomingEp < existingEp) {
        return { ack: existing, updated: false, reason: 'OLDER_EPISODE_ACK_IGNORED' };
      }

      if (
        existing.ackedEpisodeId === params.ackedEpisodeId &&
        LEVEL_RANK[params.ackedLevel] < LEVEL_RANK[existing.ackedLevel]
      ) {
        return { ack: existing, updated: false, reason: 'LOWER_SEVERITY_ACK_IGNORED' };
      }

      if (
        existing.ackedEpisodeId === params.ackedEpisodeId &&
        existing.ackedLevel === params.ackedLevel
      ) {
        return { ack: existing, updated: false, reason: 'IDEMPOTENT_ACK' };
      }

      const nextRecord: AckRecord = {
        journeyId: cleanId,
        ackedLevel: params.ackedLevel,
        ackedEpisodeId: params.ackedEpisodeId ?? existing.ackedEpisodeId,
        ackedNotificationKey: params.ackedNotificationKey ?? existing.ackedNotificationKey,
        ackedAt: params.ackedAtIso,
        ackVersion: existing.ackVersion + 1,
        updatedAt: updatedUtc,
      };
      try {
        await this.doc.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              PK: journeyPk(cleanId),
              SK: 'ACK',
              entityType: 'ACK',
              ...nextRecord,
            },
            ConditionExpression: 'attribute_exists(PK) AND ackVersion = :expectedVersion',
            ExpressionAttributeValues: {
              ':expectedVersion': existing.ackVersion,
            },
          })
        );
        return { ack: nextRecord, updated: true };
      } catch (err) {
        if (isConditionalFailure(err)) continue;
        throw err;
      }
    }

    throw new Error('Failed to store acknowledgement after concurrent updates');
  }
}

export class DynamoJourneyRepo implements JourneyRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async create(journey: Journey): Promise<void> {
    const item: Record<string, unknown> = {
      PK: journeyPk(journey.journeyId),
      SK: 'META',
      entityType: 'JOURNEY',
      ...journey,
      nextCheckAt: journey.nextCheckAt,
      createdAt: journey.createdAt,
      updatedAt: journey.updatedAt,
    };

    if (journey.status === 'ACTIVE') {
      item.gsi1pk = 'DUE';
      item.gsi1sk = toUtcIso(journey.nextCheckAt);
    }

    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
  }

  async getById(journeyId: string): Promise<Journey | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: 'META' },
        ConsistentRead: true,
      })
    );
    return res.Item ? stripJourneyKeys(res.Item as Record<string, unknown>) : null;
  }

  async listDue(nowIso: string, limit = 50): Promise<Journey[]> {
    const page = await this.listDuePage(nowIso, limit);
    return page.items;
  }

  async listDuePage(
    nowIso: string,
    limit = 50,
    cursor?: string
  ): Promise<{ items: Journey[]; nextCursor?: string }> {
    const nowUtc = toUtcIso(nowIso);
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :due AND gsi1sk <= :nowUtc',
        FilterExpression: '#status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':due': 'DUE',
          ':nowUtc': nowUtc,
          ':active': 'ACTIVE',
        },
        ExclusiveStartKey: decodeCursor(cursor),
        ScanIndexForward: true,
        Limit: limit,
      })
    );
    return {
      items: (res.Items ?? []).map((item) => stripJourneyKeys(item as Record<string, unknown>)),
      nextCursor: encodeCursor(res.LastEvaluatedKey as Record<string, unknown> | undefined),
    };
  }

  async claimLease(
    journeyId: string,
    owner: string,
    nowIso: string,
    leaseUntilIso: string
  ): Promise<string | null> {
    const nowUtc = toUtcIso(nowIso);
    const leaseUntilUtc = toUtcIso(leaseUntilIso);
    const leaseToken = randomUUID();

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression:
            'SET leaseOwner = :owner, leaseToken = :leaseToken, leaseExpiresAt = :leaseUntilUtc',
          ConditionExpression:
            'attribute_exists(PK) AND #status = :active AND gsi1sk <= :nowUtc AND (attribute_not_exists(leaseExpiresAt) OR leaseExpiresAt <= :nowUtc)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':owner': owner,
            ':leaseToken': leaseToken,
            ':leaseUntilUtc': leaseUntilUtc,
            ':active': 'ACTIVE',
            ':nowUtc': nowUtc,
          },
        })
      );
      return leaseToken;
    } catch (err) {
      if (isConditionalFailure(err)) return null;
      throw err;
    }
  }

  async releaseLease(journeyId: string, leaseToken: string): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression: 'REMOVE leaseOwner, leaseToken, leaseExpiresAt',
          ConditionExpression: 'attribute_exists(PK) AND leaseToken = :leaseToken',
          ExpressionAttributeValues: {
            ':leaseToken': leaseToken,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async updateAfterEvaluation(
    journeyId: string,
    updates: {
      leaseToken: string;
      nowIso: string;
      alertState: AlertState;
      lastRisk: RiskEvaluation;
      previousRisk?: RiskEvaluation;
      lastCheckedAt?: string;
      lastProcessedTickId?: string;
      lastTickScheduledAt?: string;
      nextCheckAt: string;
      status?: JourneyStatus;
      updatedAt: string;
    }
  ): Promise<boolean> {
    const nowUtc = toUtcIso(updates.nowIso);
    const nextCheckUtc = toUtcIso(updates.nextCheckAt);
    const targetStatus = updates.status;

    const setClauses = [
      'alertState = :alertState',
      'lastRisk = :lastRisk',
      'nextCheckAt = :nextCheckAt',
      'updatedAt = :updatedAt',
    ];
    const removeClauses = ['leaseOwner', 'leaseToken', 'leaseExpiresAt'];
    const exprNames: Record<string, string> = {};
    const exprValues: Record<string, unknown> = {
      ':alertState': updates.alertState,
      ':lastRisk': updates.lastRisk,
      ':nextCheckAt': updates.nextCheckAt,
      ':updatedAt': updates.updatedAt,
      ':leaseToken': updates.leaseToken,
      ':nowUtc': nowUtc,
    };

    if (updates.previousRisk !== undefined) {
      setClauses.push('previousRisk = :previousRisk');
      exprValues[':previousRisk'] = updates.previousRisk;
    }
    if (updates.lastCheckedAt !== undefined) {
      setClauses.push('lastCheckedAt = :lastCheckedAt');
      exprValues[':lastCheckedAt'] = updates.lastCheckedAt;
    }
    if (updates.lastProcessedTickId !== undefined) {
      setClauses.push('lastProcessedTickId = :lastProcessedTickId');
      exprValues[':lastProcessedTickId'] = updates.lastProcessedTickId;
    }
    if (updates.lastTickScheduledAt !== undefined) {
      setClauses.push('lastTickScheduledAt = :lastTickScheduledAt');
      exprValues[':lastTickScheduledAt'] = toUtcIso(updates.lastTickScheduledAt);
    }

    if (targetStatus && targetStatus !== 'ACTIVE') {
      setClauses.push('#status = :status', 'closedAt = if_not_exists(closedAt, :updatedAt)');
      exprNames['#status'] = 'status';
      exprValues[':status'] = targetStatus;
      removeClauses.push('gsi1pk', 'gsi1sk');
    } else {
      setClauses.push('gsi1pk = :due', 'gsi1sk = :nextCheckUtc');
      exprValues[':due'] = 'DUE';
      exprValues[':nextCheckUtc'] = nextCheckUtc;
      if (targetStatus) {
        setClauses.push('#status = :status');
        exprNames['#status'] = 'status';
        exprValues[':status'] = targetStatus;
      }
    }

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression: `SET ${setClauses.join(', ')} REMOVE ${removeClauses.join(', ')}`,
          ConditionExpression:
            'attribute_exists(PK) AND leaseToken = :leaseToken AND leaseExpiresAt > :nowUtc',
          ExpressionAttributeNames: Object.keys(exprNames).length > 0 ? exprNames : undefined,
          ExpressionAttributeValues: exprValues,
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async commitTickEvaluation(
    params: CommitTickEvaluationParams
  ): Promise<CommitTickEvaluationResult> {
    const nextCheckUtc = toUtcIso(params.updates.nextCheckAt);
    const keyTimeUtc = toUtcIso(params.riskEntry.tickScheduledAt ?? params.riskEntry.evaluatedAt);
    const tickScheduledUtc = toUtcIso(params.tickScheduledAtIso);
    const targetStatus = params.updates.status;

    const buildCoreItems = (
      attemptNowIso: string,
      intentStatus: RiskHistoryEntry['notificationIntentStatus']
    ) => {
      const attemptNowUtc = toUtcIso(attemptNowIso);
      const setClauses = [
        'alertState = :alertState',
        'lastRisk = :lastRisk',
        'lastCheckedAt = :lastCheckedAt',
        'lastProcessedTickId = :lastProcessedTickId',
        'lastTickScheduledAt = :lastTickScheduledAt',
        'nextCheckAt = :nextCheckAt',
        'updatedAt = :updatedAt',
      ];
      const removeClauses = ['leaseOwner', 'leaseToken', 'leaseExpiresAt'];
      const exprNames: Record<string, string> = { '#status': 'status' };
      const exprValues: Record<string, unknown> = {
        ':alertState': params.updates.alertState,
        ':lastRisk': params.updates.lastRisk,
        ':lastCheckedAt': attemptNowIso,
        ':lastProcessedTickId': params.updates.lastProcessedTickId,
        ':lastTickScheduledAt': toUtcIso(params.updates.lastTickScheduledAt),
        ':nextCheckAt': params.updates.nextCheckAt,
        ':updatedAt': attemptNowIso,
        ':leaseToken': params.leaseToken,
        ':commitNowUtc': attemptNowUtc,
        ':activeStatus': 'ACTIVE',
      };

      if (params.updates.previousRisk !== undefined) {
        setClauses.push('previousRisk = :previousRisk');
        exprValues[':previousRisk'] = params.updates.previousRisk;
      }

      if (targetStatus && targetStatus !== 'ACTIVE') {
        setClauses.push('#status = :status', 'closedAt = if_not_exists(closedAt, :updatedAt)');
        exprValues[':status'] = targetStatus;
        removeClauses.push('gsi1pk', 'gsi1sk');
      } else {
        setClauses.push('gsi1pk = :due', 'gsi1sk = :nextCheckUtc');
        exprValues[':due'] = 'DUE';
        exprValues[':nextCheckUtc'] = nextCheckUtc;
        if (targetStatus) {
          setClauses.push('#status = :status');
          exprValues[':status'] = targetStatus;
        }
      }

      const entryWithTruthfulIntent: RiskHistoryEntry = {
        ...params.riskEntry,
        alertDecision: params.notificationIntent ? 'INTENT_TRIGGERED' : 'NONE',
        notificationIntentRequested: Boolean(params.notificationIntent),
        notificationIntentStatus: intentStatus,
        delivered: false,
        notified: false,
      };

      const journeyUpdateItem = {
        Update: {
          TableName: this.tableName,
          Key: { PK: journeyPk(params.journeyId), SK: 'META' },
          UpdateExpression: `SET ${setClauses.join(', ')} REMOVE ${removeClauses.join(', ')}`,
          ConditionExpression:
            'attribute_exists(PK) AND #status = :activeStatus AND leaseToken = :leaseToken AND leaseExpiresAt > :commitNowUtc',
          ExpressionAttributeNames: exprNames,
          ExpressionAttributeValues: exprValues,
        },
      };

      const riskPutItem = {
        Put: {
          TableName: this.tableName,
          Item: {
            PK: journeyPk(params.journeyId),
            SK: `RISK#${keyTimeUtc}`,
            entityType: 'RISK_HISTORY',
            ttl: params.riskTtlEpochSeconds,
            entry: entryWithTruthfulIntent,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      };

      const tickPutItem = {
        Put: {
          TableName: this.tableName,
          Item: {
            PK: journeyPk(params.journeyId),
            SK: `TICK#${params.tickId.trim()}`,
            entityType: 'TICK_DEDUPE',
            scheduledAtUtc: tickScheduledUtc,
            ttl: params.tickTtlEpochSeconds,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      };

      const coreItems: Array<Record<string, unknown>> = [
        journeyUpdateItem,
        riskPutItem,
        tickPutItem,
      ];
      if (params.expectedAckVersion !== undefined) {
        coreItems.push(
          params.expectedAckVersion === 0
            ? {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: { PK: journeyPk(params.journeyId), SK: 'ACK' },
                  ConditionExpression: 'attribute_not_exists(PK)',
                },
              }
            : {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: { PK: journeyPk(params.journeyId), SK: 'ACK' },
                  ConditionExpression: 'attribute_exists(PK) AND ackVersion = :expectedAckVersion',
                  ExpressionAttributeValues: {
                    ':expectedAckVersion': params.expectedAckVersion,
                  },
                },
              }
        );
      }
      return coreItems;
    };

    const intents =
      params.notificationIntents && params.notificationIntents.length > 0
        ? params.notificationIntents
        : params.notificationIntent
          ? [params.notificationIntent]
          : [];
    const ackCheckIdx = params.expectedAckVersion !== undefined ? 3 : -1;
    const notifStartIdx = params.expectedAckVersion !== undefined ? 4 : 3;

    const buildNotifPutItem = (intent: NotificationRecord) => {
      const outboxKey = intent.notificationKey ?? `${intent.level}#${intent.episode}`;
      const isOutboxV2 = intent.schemaVersion === 2 || intent.status === 'PENDING';
      const nextAttemptUtc = toUtcIso(intent.nextAttemptAt ?? intent.createdAt);
      const createdUtc = toUtcIso(intent.createdAt);
      const item: Record<string, unknown> = {
        PK: journeyPk(params.journeyId),
        SK: `NOTIF#${outboxKey}`,
        entityType: 'NOTIFICATION',
        ...intent,
      };
      if (isOutboxV2) {
        item.schemaVersion = 2;
        item.nextAttemptAt = nextAttemptUtc;
        item.gsi1pk = 'OUTBOX_PENDING';
        item.gsi1sk = `${nextAttemptUtc}#${createdUtc}#${outboxKey}`;
      }
      return {
        Put: {
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      };
    };

    const initialNowIso = params.resolveCommitNowIso
      ? params.resolveCommitNowIso()
      : params.commitNowIso;
    const initialIntentStatus: RiskHistoryEntry['notificationIntentStatus'] =
      intents.length > 0 ? 'PERSISTED_CLAIMED' : 'NONE';
    const baseItems = buildCoreItems(initialNowIso, initialIntentStatus);
    const notifPutItems = intents.map(buildNotifPutItem);
    const items = [...baseItems, ...notifPutItems];

    const handleCoreCancellation = async (
      reasons: string[]
    ): Promise<CommitTickEvaluationResult | null> => {
      if (reasons[0] === 'ConditionalCheckFailed') {
        return {
          committed: false,
          reason: 'LEASE_LOST_OR_EXPIRED',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
      if (reasons[2] === 'ConditionalCheckFailed') {
        await this.releaseLease(params.journeyId, params.leaseToken);
        return {
          committed: false,
          reason: 'DUPLICATE_TICK',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
      if (ackCheckIdx >= 0 && reasons[ackCheckIdx] === 'ConditionalCheckFailed') {
        return {
          committed: false,
          reason: 'ACK_VERSION_CONFLICT',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
      return null;
    };

    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: items as NonNullable<
            ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
          >,
        })
      );
      return {
        committed: true,
        notificationClaimed: intents.length > 0,
        notificationAlreadyExists: false,
      };
    } catch (err) {
      const reasons = getTransactionCancellationReasons(err);
      if (!reasons) throw err;

      const coreOutcome = await handleCoreCancellation(reasons);
      if (coreOutcome) return coreOutcome;

      // If only pre-existing notification claim(s) caused conflict while core items passed,
      // keep any non-conflicting channel intents and retry cleanly with fresh clock.
      const priorAllNone = reasons
        .slice(0, notifStartIdx)
        .every((r) => r === 'None');
      const notifReasons = reasons.slice(notifStartIdx);
      const hasNotifConflict =
        intents.length > 0 && notifReasons.some((r) => r === 'ConditionalCheckFailed');
      if (hasNotifConflict && priorAllNone) {
        const remainingIntents = intents.filter((_, idx) => notifReasons[idx] !== 'ConditionalCheckFailed');
        const retryNowIso = params.resolveCommitNowIso
          ? params.resolveCommitNowIso()
          : params.commitNowIso;
        const retryCore = buildCoreItems(
          retryNowIso,
          remainingIntents.length > 0 ? 'PERSISTED_CLAIMED' : 'ALREADY_EXISTS'
        );
        const retryItems = [...retryCore, ...remainingIntents.map(buildNotifPutItem)];
        try {
          await this.doc.send(
            new TransactWriteCommand({
              TransactItems: retryItems as NonNullable<
                ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
              >,
            })
          );
          return {
            committed: true,
            notificationClaimed: remainingIntents.length > 0,
            notificationAlreadyExists: true,
          };
        } catch (retryErr) {
          const retryReasons = getTransactionCancellationReasons(retryErr);
          if (!retryReasons) throw retryErr;
          const retryOutcome = await handleCoreCancellation(retryReasons);
          if (retryOutcome) return retryOutcome;
          throw retryErr;
        }
      }

      throw err;
    }
  }

  async acknowledge(
    journeyId: string,
    level: Journey['alertState']['confirmedLevel'],
    ackedAtIso: string
  ): Promise<Journey | null> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression:
            'SET alertState.ackedLevel = :level, alertState.ackedAt = :ackedAt, updatedAt = :ackedAt',
          ConditionExpression: 'attribute_exists(PK) AND #status = :activeStatus',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':level': level,
            ':ackedAt': ackedAtIso,
            ':activeStatus': 'ACTIVE',
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      return res.Attributes ? stripJourneyKeys(res.Attributes as Record<string, unknown>) : null;
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
      // Terminal journeys preserve closure timestamps (`closedAt`, `lastCheckedAt`, `updatedAt`).
      try {
        const res = await this.doc.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { PK: journeyPk(journeyId), SK: 'META' },
            UpdateExpression:
              'SET alertState.ackedLevel = :level, alertState.ackedAt = :ackedAt, closedAt = if_not_exists(closedAt, updatedAt)',
            ConditionExpression: 'attribute_exists(PK) AND #status <> :activeStatus',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':level': level,
              ':ackedAt': ackedAtIso,
              ':activeStatus': 'ACTIVE',
            },
            ReturnValues: 'ALL_NEW',
          })
        );
        return res.Attributes ? stripJourneyKeys(res.Attributes as Record<string, unknown>) : null;
      } catch (termErr) {
        if (isConditionalFailure(termErr)) return null;
        throw termErr;
      }
    }
  }

  async stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression:
            'SET #status = :stopped, closedAt = if_not_exists(closedAt, :stoppedAt), updatedAt = :stoppedAt REMOVE gsi1pk, gsi1sk',
          ConditionExpression: 'attribute_exists(PK) AND #status = :active',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':stopped': 'STOPPED_BY_USER',
            ':active': 'ACTIVE',
            ':stoppedAt': stoppedAtIso,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      return res.Attributes ? stripJourneyKeys(res.Attributes as Record<string, unknown>) : null;
    } catch (err) {
      if (isConditionalFailure(err)) {
        // Idempotent when already stopped or terminal
        return this.getById(journeyId);
      }
      throw err;
    }
  }

  async bindTelegram(
    journeyId: string,
    chatId: string,
    updatedAtIso: string
  ): Promise<Journey | null> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression: 'SET telegramChatId = :chatId, updatedAt = :updatedAt',
          ConditionExpression:
            'attribute_exists(PK) AND #status = :activeStatus AND (attribute_not_exists(telegramChatId) OR telegramChatId = :chatId)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':chatId': chatId,
            ':updatedAt': updatedAtIso,
            ':activeStatus': 'ACTIVE',
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      return res.Attributes ? stripJourneyKeys(res.Attributes as Record<string, unknown>) : null;
    } catch (err) {
      if (isConditionalFailure(err)) return null;
      throw err;
    }
  }
}

export class DynamoSnapshotRepo implements SnapshotRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  private pk(label: DataLabel, trainNumber: string, startDate: string): string {
    return `SNAP#${label}#${trainNumber.trim()}#${startDate.trim()}`;
  }

  async get(
    trainNumber: string,
    startDate: string,
    label: DataLabel = 'LIVE',
    nowEpochSeconds = Math.floor(Date.now() / 1000),
    options?: { consistentRead?: boolean }
  ): Promise<TrainSnapshot | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: this.pk(label, trainNumber, startDate), SK: 'LATEST' },
        ConsistentRead: options?.consistentRead ?? true,
      })
    );
    if (!res.Item) return null;

    const ttl = res.Item.ttl as number | undefined;
    if (typeof ttl === 'number' && ttl <= nowEpochSeconds) {
      return null;
    }
    return res.Item.snapshot as TrainSnapshot;
  }

  async put(
    snapshot: TrainSnapshot,
    ttlEpochSeconds: number,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    if (!snapshot.sourceUpdatedAt || Number.isNaN(Date.parse(snapshot.sourceUpdatedAt))) {
      return false;
    }
    const sourceUpdatedAtUtc = toUtcIso(snapshot.sourceUpdatedAt);
    const maxAllowedFutureUtc = toUtcIso(
      new Date(
        nowEpochSeconds * 1000 + ENGINE_CONFIG.maxFutureClockSkewMinutes * 60_000
      ).toISOString()
    );

    if (snapshot.label === 'LIVE' && sourceUpdatedAtUtc > maxAllowedFutureUtc) {
      return false;
    }

    const pk = this.pk(snapshot.label, snapshot.trainNumber, snapshot.startDate);
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: pk,
            SK: 'LATEST',
            entityType: 'SNAPSHOT',
            sourceUpdatedAtUtc,
            fetchedAtUtc: toUtcIso(snapshot.fetchedAt),
            ttl: ttlEpochSeconds,
            snapshot,
          },
          ConditionExpression:
            snapshot.label === 'LIVE'
              ? 'attribute_not_exists(PK) OR sourceUpdatedAtUtc < :newUpdatedAtUtc OR sourceUpdatedAtUtc > :maxAllowedFutureUtc'
              : 'attribute_not_exists(PK) OR sourceUpdatedAtUtc < :newUpdatedAtUtc',
          ExpressionAttributeValues:
            snapshot.label === 'LIVE'
              ? {
                  ':newUpdatedAtUtc': sourceUpdatedAtUtc,
                  ':maxAllowedFutureUtc': maxAllowedFutureUtc,
                }
              : {
                  ':newUpdatedAtUtc': sourceUpdatedAtUtc,
                },
        })
      );
      return true;
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;

      // Parity with InMemorySnapshotRepo: if TTL expired and sourceUpdatedAt is unchanged,
      // refresh ONLY TTL without overwriting the stored snapshot payload or original fetchedAt.
      try {
        await this.doc.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { PK: pk, SK: 'LATEST' },
            UpdateExpression: 'SET #ttl = :newTtl',
            ConditionExpression:
              'attribute_exists(PK) AND sourceUpdatedAtUtc = :newUpdatedAtUtc AND attribute_exists(#ttl) AND #ttl <= :nowEpoch',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: {
              ':newTtl': ttlEpochSeconds,
              ':newUpdatedAtUtc': sourceUpdatedAtUtc,
              ':nowEpoch': nowEpochSeconds,
            },
          })
        );
        return true;
      } catch (ttlErr) {
        if (isConditionalFailure(ttlErr)) return false;
        throw ttlErr;
      }
    }
  }
}

export class DynamoRiskRepo implements RiskRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void> {
    const keyTimeUtc = toUtcIso(entry.tickScheduledAt ?? entry.evaluatedAt);
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: journeyPk(entry.journeyId),
            SK: `RISK#${keyTimeUtc}`,
            entityType: 'RISK_HISTORY',
            ttl: ttlEpochSeconds,
            entry,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
    } catch (err) {
      if (isConditionalFailure(err)) {
        // Idempotent retry after crash before tick completion
        return;
      }
      throw err;
    }
  }

  async listByJourney(
    journeyId: string,
    limit = 50,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<RiskHistoryEntry[]> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': journeyPk(journeyId),
          ':prefix': 'RISK#',
        },
        ScanIndexForward: false,
        Limit: limit,
      })
    );

    const valid = (res.Items ?? [])
      .filter((item) => typeof item.ttl !== 'number' || item.ttl > nowEpochSeconds)
      .map((item) => item.entry as RiskHistoryEntry);

    return valid.reverse();
  }

  async listAcceptedByJourneyPage(
    journeyId: string,
    options: {
      limit: number;
      nowEpochSeconds?: number;
      cursor?: string;
      maxRawPages?: number;
      pageSize?: number;
    }
  ): Promise<RiskHistoryPage> {
    const limit = Math.max(1, options.limit);
    const nowEpochSeconds = options.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    const maxRawPages = Math.max(1, options.maxRawPages ?? 10);
    const pageSize = Math.max(1, options.pageSize ?? 100);
    const cursorSk = decodeRiskCursor(options.cursor);

    const pk = journeyPk(journeyId);
    let exclusiveStartKey: Record<string, unknown> | undefined = cursorSk
      ? { PK: pk, SK: cursorSk }
      : undefined;

    const collected: RiskHistoryEntry[] = [];
    let pagesScanned = 0;
    let scannedCount = 0;
    let hasMore = false;
    let nextCursor: string | undefined;

    while (pagesScanned < maxRawPages && collected.length < limit) {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: {
            ':pk': pk,
            ':prefix': 'RISK#',
          },
          ScanIndexForward: false,
          Limit: pageSize,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        })
      );

      pagesScanned += 1;
      const items = res.Items ?? [];

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        scannedCount += 1;
        const entry = item.entry as RiskHistoryEntry;
        const validTtl = typeof item.ttl !== 'number' || item.ttl > nowEpochSeconds;
        if (validTtl && !isRejectedHistoryEntry(entry)) {
          collected.push(entry);
          if (collected.length >= limit) {
            hasMore = i < items.length - 1 || Boolean(res.LastEvaluatedKey);
            if (hasMore && typeof item.SK === 'string') {
              nextCursor = encodeRiskCursor(item.SK);
            }
            break;
          }
        }
      }

      if (collected.length >= limit || !res.LastEvaluatedKey) {
        exclusiveStartKey = undefined;
        break;
      }

      exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown>;
    }

    if (collected.length < limit && exclusiveStartKey) {
      hasMore = true;
      if (typeof exclusiveStartKey.SK === 'string') {
        nextCursor = encodeRiskCursor(exclusiveStartKey.SK);
      }
    }

    collected.reverse();
    return {
      items: collected,
      ...(nextCursor ? { nextCursor } : {}),
      scannedCount,
      truncated: hasMore,
    };
  }
}

export class DynamoNotificationRepo implements NotificationRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  private outboxKey(record: Pick<NotificationRecord, 'level' | 'episode' | 'notificationKey'>): string {
    return record.notificationKey ?? `${record.level}#${record.episode}`;
  }

  private sk(outboxKey: string): string {
    return `NOTIF#${outboxKey}`;
  }

  async claim(record: NotificationRecord): Promise<boolean> {
    const k = this.outboxKey(record);
    const isOutboxV2Pending =
      record.schemaVersion === 2 &&
      (record.status === 'PENDING' || record.status === 'FAILED' || record.status === 'CLAIMED');
    const item: Record<string, unknown> = {
      PK: journeyPk(record.journeyId),
      SK: this.sk(k),
      entityType: 'NOTIFICATION',
      ...record,
    };
    if (isOutboxV2Pending) {
      const nextAttemptUtc = toUtcIso(
        record.status === 'CLAIMED' && record.claimExpiresAt
          ? record.claimExpiresAt
          : (record.nextAttemptAt ?? record.createdAt)
      );
      const createdUtc = toUtcIso(record.createdAt);
      item.nextAttemptAt = nextAttemptUtc;
      item.gsi1pk = 'OUTBOX_PENDING';
      item.gsi1sk = `${nextAttemptUtc}#${createdUtc}#${k}`;
    }
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async markSent(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    sentAtIso: string
  ): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: this.sk(`${level}#${episode}`) },
        UpdateExpression: 'SET #status = :sent, sentAt = :sentAt',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':sent': 'SENT',
          ':sentAt': sentAtIso,
        },
      })
    );
  }

  async markFailed(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    retryCount: number
  ): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: this.sk(`${level}#${episode}`) },
        UpdateExpression: 'SET #status = :failed, retryCount = :retryCount',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':failed': 'FAILED',
          ':retryCount': retryCount,
        },
      })
    );
  }

  async markAcked(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    ackedAtIso: string
  ): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: this.sk(`${level}#${episode}`) },
        UpdateExpression: 'SET #status = :acked, ackedAt = :ackedAt',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':acked': 'ACKED',
          ':ackedAt': ackedAtIso,
        },
      })
    );
  }

  async listByJourney(journeyId: string): Promise<NotificationRecord[]> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': journeyPk(journeyId),
          ':prefix': 'NOTIF#',
        },
        ConsistentRead: true,
      })
    );
    return (res.Items ?? [])
      .map((item) => stripNotificationKeys(item as Record<string, unknown>))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listPageByJourney(
    journeyId: string,
    limit = 20,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': journeyPk(journeyId),
          ':prefix': 'NOTIF#',
        },
        ExclusiveStartKey: decodeCursor(cursor),
        ScanIndexForward: false,
        Limit: limit,
        ConsistentRead: true,
      })
    );
    return {
      items: (res.Items ?? []).map((item) =>
        stripNotificationKeys(item as Record<string, unknown>)
      ),
      nextCursor: encodeCursor(res.LastEvaluatedKey as Record<string, unknown> | undefined),
    };
  }

  async listPendingOutboxPage(
    nowUtcIso: string,
    limit = 25,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }> {
    const upperBound = `${toUtcIso(nowUtcIso)}~`;
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pending AND gsi1sk <= :upper',
        FilterExpression: 'schemaVersion = :v2',
        ExpressionAttributeValues: {
          ':pending': 'OUTBOX_PENDING',
          ':upper': upperBound,
          ':v2': 2,
        },
        ExclusiveStartKey: decodeCursor(cursor),
        ScanIndexForward: true,
        Limit: limit,
      })
    );
    return {
      items: (res.Items ?? []).map((item) =>
        stripNotificationKeys(item as Record<string, unknown>)
      ),
      nextCursor: encodeCursor(res.LastEvaluatedKey as Record<string, unknown> | undefined),
    };
  }

  async claimOutboxForDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.claimExpiresAtUtc);
    const cleanKey = params.outboxKey.trim();

    const getRes = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(params.journeyId), SK: this.sk(cleanKey) },
        ConsistentRead: true,
      })
    );
    if (!getRes.Item || getRes.Item.schemaVersion !== 2) return false;
    const createdUtc = toUtcIso(String(getRes.Item.createdAt));

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(params.journeyId), SK: this.sk(cleanKey) },
          UpdateExpression:
            'SET #status = :claimed, claimToken = :claimToken, claimExpiresAt = :expUtc, nextAttemptAt = :expUtc, gsi1pk = :outboxPending, gsi1sk = :nextGsiSk',
          ConditionExpression:
            'attribute_exists(PK) AND schemaVersion = :v2 AND ((#status = :pending AND nextAttemptAt <= :nowUtc) OR (#status = :failed AND nextAttemptAt <= :nowUtc) OR (#status = :claimed AND claimExpiresAt <= :nowUtc))',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':claimed': 'CLAIMED',
            ':pending': 'PENDING',
            ':failed': 'FAILED',
            ':v2': 2,
            ':claimToken': params.claimToken,
            ':nowUtc': nowUtc,
            ':expUtc': expUtc,
            ':outboxPending': 'OUTBOX_PENDING',
            ':nextGsiSk': `${expUtc}#${createdUtc}#${cleanKey}`,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async completeOutboxDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    outcome: 'SENT' | 'SUPPRESSED';
    suppressedReason?: string;
    telegramMessageId?: number;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const setClauses = ['#status = :outcome'];
    const exprValues: Record<string, unknown> = {
      ':outcome': params.outcome,
      ':claimed': 'CLAIMED',
      ':claimToken': params.claimToken,
      ':nowUtc': nowUtc,
    };
    if (params.outcome === 'SENT') {
      setClauses.push('sentAt = :nowUtc', 'deliveredAt = :nowUtc');
      if (params.telegramMessageId !== undefined) {
        setClauses.push('telegramMessageId = :tgMsgId');
        exprValues[':tgMsgId'] = params.telegramMessageId;
      }
    } else {
      setClauses.push('suppressedAt = :nowUtc');
      if (params.suppressedReason) {
        setClauses.push('suppressedReason = :supReason');
        exprValues[':supReason'] = params.suppressedReason;
      }
    }

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(params.journeyId), SK: this.sk(params.outboxKey.trim()) },
          UpdateExpression: `SET ${setClauses.join(', ')} REMOVE gsi1pk, gsi1sk, claimToken, claimExpiresAt, nextAttemptAt`,
          ConditionExpression:
            'attribute_exists(PK) AND #status = :claimed AND claimToken = :claimToken AND claimExpiresAt > :nowUtc',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: exprValues,
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async failOutboxDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    nextAttemptAtUtc: string;
    retryCount: number;
    maxAttempts: number;
    errorMessage: string;
  }): Promise<'FAILED' | 'PERMANENT_FAILED' | 'CLAIM_LOST'> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const nextAttemptUtc = toUtcIso(params.nextAttemptAtUtc);
    const cleanKey = params.outboxKey.trim();

    const getRes = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(params.journeyId), SK: this.sk(cleanKey) },
        ConsistentRead: true,
      })
    );
    if (!getRes.Item) return 'CLAIM_LOST';
    const createdUtc = toUtcIso(String(getRes.Item.createdAt));

    const exhausted = params.retryCount >= params.maxAttempts;
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(params.journeyId), SK: this.sk(cleanKey) },
          UpdateExpression: exhausted
            ? 'SET #status = :permFailed, retryCount = :retryCount, lastError = :err REMOVE gsi1pk, gsi1sk, claimToken, claimExpiresAt, nextAttemptAt'
            : 'SET #status = :failed, retryCount = :retryCount, lastError = :err, nextAttemptAt = :nextAttempt, gsi1pk = :outboxPending, gsi1sk = :nextGsiSk REMOVE claimToken, claimExpiresAt',
          ConditionExpression:
            'attribute_exists(PK) AND #status = :claimed AND claimToken = :claimToken AND claimExpiresAt > :nowUtc',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: exhausted
            ? {
                ':permFailed': 'PERMANENT_FAILED',
                ':claimed': 'CLAIMED',
                ':claimToken': params.claimToken,
                ':nowUtc': nowUtc,
                ':retryCount': params.retryCount,
                ':err': params.errorMessage.slice(0, 500),
              }
            : {
                ':failed': 'FAILED',
                ':claimed': 'CLAIMED',
                ':claimToken': params.claimToken,
                ':nowUtc': nowUtc,
                ':retryCount': params.retryCount,
                ':err': params.errorMessage.slice(0, 500),
                ':nextAttempt': nextAttemptUtc,
                ':outboxPending': 'OUTBOX_PENDING',
                ':nextGsiSk': `${nextAttemptUtc}#${createdUtc}#${cleanKey}`,
              },
        })
      );
      return exhausted ? 'PERMANENT_FAILED' : 'FAILED';
    } catch (err) {
      if (isConditionalFailure(err)) return 'CLAIM_LOST';
      throw err;
    }
  }

  async saveDashboardNotification(record: DashboardNotificationRecord): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: journeyPk(record.journeyId),
            SK: `DASH#${record.notificationKey}`,
            entityType: 'DASHBOARD_NOTIFICATION',
            ...record,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async listDashboardNotifications(
    journeyId: string,
    limit = 20,
    cursor?: string
  ): Promise<{ items: DashboardNotificationRecord[]; nextCursor?: string }> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': journeyPk(journeyId),
          ':prefix': 'DASH#',
        },
        ExclusiveStartKey: decodeCursor(cursor),
        ScanIndexForward: false,
        Limit: limit,
        ConsistentRead: true,
      })
    );
    return {
      items: (res.Items ?? []).map((item) => {
        const { PK: _pk, SK: _sk, entityType: _et, ...rest } = item as Record<string, unknown>;
        return rest as unknown as DashboardNotificationRecord;
      }),
      nextCursor: encodeCursor(res.LastEvaluatedKey as Record<string, unknown> | undefined),
    };
  }
}

export class DynamoBudgetRepo implements BudgetRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  private key(cycleKey: string) {
    return { PK: `BUDGET#${cycleKey.trim()}`, SK: 'RAILRADAR' };
  }

  private campaignKeyObj(campaignKey = 'B4') {
    const key = campaignKey.trim().toUpperCase() || 'B4';
    return { PK: `PROOF_CAMPAIGN#${key}`, SK: 'META' };
  }

  async isProofCampaignOpen(campaignKey = 'B4'): Promise<boolean> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.campaignKeyObj(campaignKey),
        ConsistentRead: true,
      })
    );
    if (!res.Item) return false;
    return res.Item.status !== 'CLOSED';
  }

  async get(
    cycleKey: string,
    limit = DEFAULT_BUDGET_LIMIT,
    reserveFloor = DEFAULT_RESERVE_FLOOR
  ): Promise<BudgetState> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.key(cycleKey),
        ConsistentRead: true,
      })
    );
    const used = typeof res.Item?.used === 'number' ? res.Item.used : 0;
    const isSynced = res.Item?.isSynced === true;
    const storedLimit =
      isSynced && typeof res.Item?.limit === 'number' ? res.Item.limit : limit;
    const storedReserve =
      isSynced && typeof res.Item?.reserveFloor === 'number'
        ? res.Item.reserveFloor
        : reserveFloor;
    const lastSyncedAt =
      typeof res.Item?.lastSyncedAt === 'string' ? res.Item.lastSyncedAt : undefined;

    return buildBudgetState({
      cycleKey,
      used,
      limit: storedLimit,
      reserveFloor: storedReserve,
      lastSyncedAt,
      isSynced,
    });
  }

  private buildTryConsumeUpdate(params: {
    cycleKey: string;
    activeLimit: number;
    activeReserve: number;
    effectiveLimit: number;
    requireSynced: boolean;
    nowIso: string;
  }): {
    TableName: string;
    Key: Record<string, unknown>;
    UpdateExpression: string;
    ConditionExpression: string;
    ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues: Record<string, unknown>;
  } {
    if (params.requireSynced) {
      return {
        TableName: this.tableName,
        Key: this.key(params.cycleKey),
        UpdateExpression: 'SET #used = #used + :one, updatedAt = :updatedAt',
        ConditionExpression:
          'attribute_exists(PK) AND isSynced = :trueVal AND #reserveFloor >= :minReserve AND ((attribute_exists(effectiveLimit) AND #used < effectiveLimit) OR (attribute_not_exists(effectiveLimit) AND #used < :effectiveLimit))',
        ExpressionAttributeNames: {
          '#used': 'used',
          '#reserveFloor': 'reserveFloor',
        },
        ExpressionAttributeValues: {
          ':one': 1,
          ':trueVal': true,
          ':minReserve': DEFAULT_RESERVE_FLOOR,
          ':effectiveLimit': params.effectiveLimit,
          ':updatedAt': params.nowIso,
        },
      };
    }

    return {
      TableName: this.tableName,
      Key: this.key(params.cycleKey),
      UpdateExpression:
        'SET #used = if_not_exists(#used, :zero) + :one, #limit = if_not_exists(#limit, :limit), #reserveFloor = if_not_exists(#reserveFloor, :reserveFloor), effectiveLimit = if_not_exists(effectiveLimit, :effectiveLimit), isSynced = if_not_exists(isSynced, :falseVal), updatedAt = :updatedAt',
      ConditionExpression:
        '(attribute_not_exists(#used) AND :effectiveLimit > :zero) OR (attribute_exists(effectiveLimit) AND #used < effectiveLimit) OR (attribute_not_exists(effectiveLimit) AND #used < :effectiveLimit)',
      ExpressionAttributeNames: {
        '#used': 'used',
        '#limit': 'limit',
        '#reserveFloor': 'reserveFloor',
      },
      ExpressionAttributeValues: {
        ':zero': 0,
        ':one': 1,
        ':limit': params.activeLimit,
        ':reserveFloor': params.activeReserve,
        ':falseVal': false,
        ':effectiveLimit': params.effectiveLimit,
        ':updatedAt': params.nowIso,
      },
    };
  }

  private async tryConsumeOutsideOpenProofCampaign(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options: { requireSynced?: boolean; campaignKey?: string }
  ): Promise<{ allowed: boolean; reason?: string; state: BudgetState }> {
    const campaignKey = (options.campaignKey ?? 'B4').trim().toUpperCase() || 'B4';
    const requireSynced = Boolean(options.requireSynced);
    const maxConflictRetries = 8;

    for (let attempt = 0; attempt <= maxConflictRetries; attempt++) {
      const current = await this.get(cycleKey, limit, reserveFloor);
      const activeLimit = current.isSynced ? current.limit : limit;
      const activeReserve = current.isSynced ? current.reserveFloor : reserveFloor;
      const effectiveLimit = Math.max(0, activeLimit - activeReserve);

      if (requireSynced) {
        if (!current.isSynced) {
          return { allowed: false, reason: 'BUDGET_UNSYNCED', state: current };
        }
        if (activeReserve < DEFAULT_RESERVE_FLOOR) {
          return { allowed: false, reason: 'BUDGET_RESERVE_VIOLATED', state: current };
        }
      }
      if (effectiveLimit <= 0) {
        return { allowed: false, reason: 'BUDGET_PROTECTED', state: current };
      }

      const updateItem = this.buildTryConsumeUpdate({
        cycleKey,
        activeLimit,
        activeReserve,
        effectiveLimit,
        requireSynced,
        nowIso: new Date().toISOString(),
      });

      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              { Update: updateItem },
              {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: this.campaignKeyObj(campaignKey),
                  ConditionExpression: 'attribute_not_exists(PK) OR #status = :closedStatus',
                  ExpressionAttributeNames: {
                    '#status': 'status',
                  },
                  ExpressionAttributeValues: {
                    ':closedStatus': 'CLOSED',
                  },
                },
              },
            ],
          })
        );

        return {
          allowed: true,
          state: buildBudgetState({
            cycleKey,
            used: current.used + 1,
            limit: activeLimit,
            reserveFloor: activeReserve,
            lastSyncedAt: current.lastSyncedAt,
            isSynced: current.isSynced,
          }),
        };
      } catch (err) {
        const reasons = getTransactionCancellationReasons(err);
        if (isTransactionConflictError(err)) {
          if (attempt < maxConflictRetries) {
            await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 15)));
            continue;
          }
          const state = await this.get(cycleKey, limit, reserveFloor);
          return { allowed: false, reason: 'BUDGET_TX_CONTENTION', state };
        }
        if (reasons) {
          const state = await this.get(cycleKey, limit, reserveFloor);
          if (reasons[1] === 'ConditionalCheckFailed') {
            return { allowed: false, reason: 'PROOF_CAMPAIGN_ACTIVE', state };
          }
          if (reasons[0] === 'ConditionalCheckFailed') {
            return { allowed: false, reason: 'BUDGET_PROTECTED', state };
          }
          return { allowed: false, reason: 'BUDGET_TX_CONTENTION', state };
        }
        if (isConditionalFailure(err)) {
          const state = await this.get(cycleKey, limit, reserveFloor);
          return { allowed: false, reason: 'BUDGET_PROTECTED', state };
        }
        throw err;
      }
    }

    const finalState = await this.get(cycleKey, limit, reserveFloor);
    return { allowed: false, reason: 'BUDGET_TX_CONTENTION', state: finalState };
  }

  async tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): Promise<{ allowed: boolean; reason?: string; state: BudgetState }> {
    if (options?.rejectIfProofCampaignOpen) {
      return this.tryConsumeOutsideOpenProofCampaign(cycleKey, limit, reserveFloor, options);
    }

    const current = await this.get(cycleKey, limit, reserveFloor);
    const activeLimit = current.isSynced ? current.limit : limit;
    const activeReserve = current.isSynced ? current.reserveFloor : reserveFloor;
    const effectiveLimit = Math.max(0, activeLimit - activeReserve);

    if (options?.requireSynced) {
      if (!current.isSynced || activeReserve < DEFAULT_RESERVE_FLOOR || effectiveLimit <= 0) {
        return { allowed: false, state: current };
      }

      try {
        const res = await this.doc.send(
          new UpdateCommand({
            ...this.buildTryConsumeUpdate({
              cycleKey,
              activeLimit,
              activeReserve,
              effectiveLimit,
              requireSynced: true,
              nowIso: new Date().toISOString(),
            }),
            ReturnValues: 'ALL_NEW',
          })
        );

        const used = typeof res.Attributes?.used === 'number' ? res.Attributes.used : 1;
        const storedLimit =
          typeof res.Attributes?.limit === 'number' ? res.Attributes.limit : activeLimit;
        const storedReserve =
          typeof res.Attributes?.reserveFloor === 'number'
            ? res.Attributes.reserveFloor
            : activeReserve;
        const lastSyncedAt =
          typeof res.Attributes?.lastSyncedAt === 'string'
            ? res.Attributes.lastSyncedAt
            : undefined;

        return {
          allowed: true,
          state: buildBudgetState({
            cycleKey,
            used,
            limit: storedLimit,
            reserveFloor: storedReserve,
            lastSyncedAt,
            isSynced: true,
          }),
        };
      } catch (err) {
        if (isConditionalFailure(err)) {
          const state = await this.get(cycleKey, limit, reserveFloor);
          return { allowed: false, state };
        }
        throw err;
      }
    }

    if (effectiveLimit <= 0) {
      return { allowed: false, state: current };
    }

    try {
      const res = await this.doc.send(
        new UpdateCommand({
          ...this.buildTryConsumeUpdate({
            cycleKey,
            activeLimit,
            activeReserve,
            effectiveLimit,
            requireSynced: false,
            nowIso: new Date().toISOString(),
          }),
          ReturnValues: 'ALL_NEW',
        })
      );

      const used = typeof res.Attributes?.used === 'number' ? res.Attributes.used : 1;
      const storedLimit =
        typeof res.Attributes?.limit === 'number' ? res.Attributes.limit : activeLimit;
      const storedReserve =
        typeof res.Attributes?.reserveFloor === 'number'
          ? res.Attributes.reserveFloor
          : activeReserve;
      const lastSyncedAt =
        typeof res.Attributes?.lastSyncedAt === 'string'
          ? res.Attributes.lastSyncedAt
          : undefined;
      const isSynced = res.Attributes?.isSynced === true;

      return {
        allowed: true,
        state: buildBudgetState({
          cycleKey,
          used,
          limit: storedLimit,
          reserveFloor: storedReserve,
          lastSyncedAt,
          isSynced,
        }),
      };
    } catch (err) {
      if (isConditionalFailure(err)) {
        const state = await this.get(cycleKey, limit, reserveFloor);
        return { allowed: false, state };
      }
      throw err;
    }
  }

  async syncFromProvider(params: {
    cycleKey: string;
    used: number;
    limit: number;
    reserveFloor?: number;
    syncedAtIso: string;
  }): Promise<{ updated: boolean; reason?: string; state: BudgetState }> {
    if (!Number.isInteger(params.used) || params.used < 0) {
      throw new Error('Synced used count must be a non-negative integer');
    }
    if (!Number.isInteger(params.limit) || params.limit <= 0) {
      throw new Error('Synced limit must be a positive integer');
    }
    const reserveFloor = Math.max(
      DEFAULT_RESERVE_FLOOR,
      params.reserveFloor ?? DEFAULT_RESERVE_FLOOR
    );
    const syncedAtUtc = toUtcIso(params.syncedAtIso);

    // Retry boundedly in case concurrent consumption updates `used` between read & conditional write
    for (let attempt = 0; attempt < 5; attempt++) {
      const existingRes = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: this.key(params.cycleKey),
          ConsistentRead: true,
        })
      );
      const item = existingRes.Item as Record<string, unknown> | undefined;
      const existingUsed = typeof item?.used === 'number' ? item.used : 0;
      const existingLastSyncedUtc =
        typeof item?.lastSyncedAtUtc === 'string' ? item.lastSyncedAtUtc : undefined;

      if (existingLastSyncedUtc && syncedAtUtc < existingLastSyncedUtc) {
        return {
          updated: false,
          reason: 'STALE_SYNC_TIMESTAMP',
          state: await this.get(params.cycleKey, params.limit, reserveFloor),
        };
      }

      const reconciledUsed = Math.max(existingUsed, params.used);
      const effectiveLimit = Math.max(0, params.limit - reserveFloor);

      try {
        await this.doc.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: this.key(params.cycleKey),
            UpdateExpression:
              'SET #used = :reconciledUsed, #limit = :limit, #reserveFloor = :reserveFloor, effectiveLimit = :effectiveLimit, lastSyncedAt = :syncedAtIso, lastSyncedAtUtc = :syncedAtUtc, isSynced = :trueVal, updatedAt = :syncedAtUtc',
            ConditionExpression: item
              ? '(attribute_not_exists(#used) OR #used = :existingUsed) AND (attribute_not_exists(lastSyncedAtUtc) OR lastSyncedAtUtc <= :syncedAtUtc)'
              : 'attribute_not_exists(PK)',
            ExpressionAttributeNames: {
              '#used': 'used',
              '#limit': 'limit',
              '#reserveFloor': 'reserveFloor',
            },
            ExpressionAttributeValues: item
              ? {
                  ':reconciledUsed': reconciledUsed,
                  ':existingUsed': existingUsed,
                  ':limit': params.limit,
                  ':reserveFloor': reserveFloor,
                  ':effectiveLimit': effectiveLimit,
                  ':syncedAtIso': params.syncedAtIso,
                  ':syncedAtUtc': syncedAtUtc,
                  ':trueVal': true,
                }
              : {
                  ':reconciledUsed': reconciledUsed,
                  ':limit': params.limit,
                  ':reserveFloor': reserveFloor,
                  ':effectiveLimit': effectiveLimit,
                  ':syncedAtIso': params.syncedAtIso,
                  ':syncedAtUtc': syncedAtUtc,
                  ':trueVal': true,
                },
          })
        );

        return {
          updated: true,
          reason:
            reconciledUsed > params.used ? 'CLAMPED_TO_HIGHER_INTERNAL_USAGE' : undefined,
          state: buildBudgetState({
            cycleKey: params.cycleKey,
            used: reconciledUsed,
            limit: params.limit,
            reserveFloor,
            lastSyncedAt: params.syncedAtIso,
            isSynced: true,
          }),
        };
      } catch (err) {
        if (!isConditionalFailure(err)) {
          throw err;
        }
      }
    }

    throw new Error('Failed to synchronize budget after concurrent updates');
  }
}

export class DynamoWatchdogRepo implements WatchdogRepo {
  private readonly key = { PK: 'WATCHDOG#MONITOR', SK: 'STATE' };

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async getState(): Promise<WatchdogState> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.key,
        ConsistentRead: true,
      })
    );
    if (!res.Item) {
      return { consecutiveErrors: 0, activeDueCount: 0 };
    }
    return {
      lastTickReceivedAt:
        typeof res.Item.lastTickReceivedAt === 'string'
          ? res.Item.lastTickReceivedAt
          : undefined,
      lastWorkerHeartbeatAt:
        typeof res.Item.lastWorkerHeartbeatAt === 'string'
          ? res.Item.lastWorkerHeartbeatAt
          : undefined,
      lastSuccessfulProcessAt:
        typeof res.Item.lastSuccessfulProcessAt === 'string'
          ? res.Item.lastSuccessfulProcessAt
          : undefined,
      lastError: typeof res.Item.lastError === 'string' ? res.Item.lastError : undefined,
      lastErrorAt: typeof res.Item.lastErrorAt === 'string' ? res.Item.lastErrorAt : undefined,
      consecutiveErrors:
        typeof res.Item.consecutiveErrors === 'number' ? res.Item.consecutiveErrors : 0,
      activeDueCount: typeof res.Item.activeDueCount === 'number' ? res.Item.activeDueCount : 0,
    };
  }

  async recordTickReceived(atIso: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: this.key,
        UpdateExpression:
          'SET entityType = :et, lastTickReceivedAt = :atIso, consecutiveErrors = if_not_exists(consecutiveErrors, :zero), activeDueCount = if_not_exists(activeDueCount, :zero)',
        ExpressionAttributeValues: {
          ':et': 'WATCHDOG',
          ':atIso': atIso,
          ':zero': 0,
        },
      })
    );
  }

  async recordWorkerHeartbeat(atIso: string, activeDueCount?: number): Promise<void> {
    const setClauses = [
      'entityType = :et',
      'lastWorkerHeartbeatAt = :atIso',
      'consecutiveErrors = if_not_exists(consecutiveErrors, :zero)',
    ];
    const exprValues: Record<string, unknown> = {
      ':et': 'WATCHDOG',
      ':atIso': atIso,
      ':zero': 0,
    };
    if (typeof activeDueCount === 'number') {
      setClauses.push('activeDueCount = :due');
      exprValues[':due'] = activeDueCount;
    } else {
      setClauses.push('activeDueCount = if_not_exists(activeDueCount, :zero)');
    }
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: this.key,
        UpdateExpression: `SET ${setClauses.join(', ')}`,
        ExpressionAttributeValues: exprValues,
      })
    );
  }

  async recordTickSuccess(atIso: string, activeDueCount?: number): Promise<void> {
    const setClauses = [
      'entityType = :et',
      'lastSuccessfulProcessAt = :atIso',
      'lastWorkerHeartbeatAt = :atIso',
      'consecutiveErrors = :zero',
    ];
    const exprValues: Record<string, unknown> = {
      ':et': 'WATCHDOG',
      ':atIso': atIso,
      ':zero': 0,
    };
    if (typeof activeDueCount === 'number') {
      setClauses.push('activeDueCount = :due');
      exprValues[':due'] = activeDueCount;
    }
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: this.key,
        UpdateExpression: `SET ${setClauses.join(', ')}`,
        ExpressionAttributeValues: exprValues,
      })
    );
  }

  async recordTickError(atIso: string, errorMessage: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: this.key,
        UpdateExpression:
          'SET entityType = :et, lastWorkerHeartbeatAt = :atIso, lastErrorAt = :atIso, lastError = :err, consecutiveErrors = if_not_exists(consecutiveErrors, :zero) + :one',
        ExpressionAttributeValues: {
          ':et': 'WATCHDOG',
          ':atIso': atIso,
          ':err': errorMessage.slice(0, 500),
          ':zero': 0,
          ':one': 1,
        },
      })
    );
  }
}

export class DynamoTickDedupeRepo implements TickDedupeRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async hasProcessedTick(
    journeyId: string,
    tickId: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: `TICK#${tickId.trim()}` },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return false;
    const ttl = res.Item.ttl as number | undefined;
    if (typeof ttl === 'number' && ttl <= nowEpochSeconds) return false;
    return true;
  }

  async markTickProcessed(
    journeyId: string,
    tickId: string,
    scheduledAtIso: string,
    ttlEpochSeconds: number
  ): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: journeyPk(journeyId),
            SK: `TICK#${tickId.trim()}`,
            entityType: 'TICK_DEDUPE',
            scheduledAtUtc: toUtcIso(scheduledAtIso),
            ttl: ttlEpochSeconds,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }
}

export class DynamoTelegramRepo implements TelegramRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async createBindingCode(params: {
    codeHash: string;
    journeyId: string;
    createdAtIso: string;
    expiresAtIso: string;
    ttlEpochSeconds: number;
  }): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `TG_BIND#${params.codeHash}`,
          SK: 'META',
          entityType: 'TELEGRAM_BINDING',
          codeHash: params.codeHash,
          journeyId: params.journeyId,
          status: 'ACTIVE',
          createdAt: toUtcIso(params.createdAtIso),
          expiresAt: toUtcIso(params.expiresAtIso),
          ttl: params.ttlEpochSeconds,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
  }

  async bindChatWithCode(params: {
    codeHash: string;
    chatId: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult> {
    const nowUtc = toUtcIso(params.nowUtcIso);

    const inspectState = async (): Promise<TelegramBindingConsumeResult & { journey?: Journey }> => {
      const bindRes = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `TG_BIND#${params.codeHash}`, SK: 'META' },
          ConsistentRead: true,
        })
      );
      if (!bindRes.Item) return { status: 'INVALID' };
      const b = bindRes.Item as Record<string, unknown>;
      const journeyId = String(b.journeyId ?? '');
      if (!journeyId) return { status: 'INVALID' };

      const jRes = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          ConsistentRead: true,
        })
      );
      const journey = jRes.Item
        ? stripJourneyKeys(jRes.Item as Record<string, unknown>)
        : null;

      if (b.status === 'CONSUMED') {
        if (b.consumedByChatId === params.chatId && journey && journey.telegramChatId === params.chatId) {
          return {
            status: 'BOUND',
            journeyId,
            journey,
            alreadyBoundToSameChat: true,
          };
        }
        return { status: 'ALREADY_USED' };
      }
      if (b.status === 'REVOKED') return { status: 'REVOKED' };
      if (typeof b.expiresAt === 'string' && b.expiresAt <= nowUtc) return { status: 'EXPIRED' };
      if (!journey) return { status: 'JOURNEY_NOT_FOUND' };
      if (journey.status !== 'ACTIVE') return { status: 'JOURNEY_NOT_ACTIVE' };
      if (journey.telegramChatId && journey.telegramChatId !== params.chatId) {
        return { status: 'JOURNEY_ALREADY_BOUND' };
      }
      return { status: 'BOUND', journeyId, journey };
    };

    const pre = await inspectState();
    if (pre.status !== 'BOUND' || pre.alreadyBoundToSameChat) {
      return pre;
    }

    const journeyId = pre.journeyId;
    const prevSame = pre.journey?.telegramChatId === params.chatId;

    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: { PK: `TG_BIND#${params.codeHash}`, SK: 'META' },
                UpdateExpression:
                  'SET #status = :consumed, consumedAt = :nowUtc, consumedByChatId = :chatId',
                ConditionExpression:
                  'attribute_exists(PK) AND #status = :active AND expiresAt > :nowUtc',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':consumed': 'CONSUMED',
                  ':active': 'ACTIVE',
                  ':nowUtc': nowUtc,
                  ':chatId': params.chatId,
                },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: { PK: journeyPk(journeyId), SK: 'META' },
                UpdateExpression: 'SET telegramChatId = :chatId, updatedAt = :updatedAt',
                ConditionExpression:
                  'attribute_exists(PK) AND #status = :jActive AND (attribute_not_exists(telegramChatId) OR telegramChatId = :chatId)',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':chatId': params.chatId,
                  ':updatedAt': nowUtc,
                  ':jActive': 'ACTIVE',
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  PK: `TG_CHAT#${params.chatId}`,
                  SK: `JOURNEY#${journeyId}`,
                  entityType: 'TELEGRAM_CHAT_LINK',
                  journeyId,
                  linkedAt: nowUtc,
                },
              },
            },
          ],
        })
      );

      const boundJourney: Journey | undefined = pre.journey
        ? { ...pre.journey, telegramChatId: params.chatId, updatedAt: nowUtc }
        : undefined;
      return {
        status: 'BOUND',
        journeyId,
        journey: boundJourney,
        alreadyBoundToSameChat: prevSame,
      };
    } catch (err) {
      const reasons = getTransactionCancellationReasons(err);
      if (!reasons && !isConditionalFailure(err)) throw err;
      const post = await inspectState();
      if (post.status === 'BOUND') {
        return post.alreadyBoundToSameChat ? post : { status: 'CONCURRENT_CONFLICT' };
      }
      return post;
    }
  }

  async consumeBindingCode(params: {
    codeHash: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `TG_BIND#${params.codeHash}`, SK: 'META' },
          UpdateExpression: 'SET #status = :consumed, consumedAt = :nowUtc',
          ConditionExpression: 'attribute_exists(PK) AND #status = :active AND expiresAt > :nowUtc',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':consumed': 'CONSUMED',
            ':active': 'ACTIVE',
            ':nowUtc': nowUtc,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      const journeyId = String(res.Attributes?.journeyId ?? '');
      return journeyId ? { status: 'BOUND', journeyId } : { status: 'INVALID' };
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
      const existing = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `TG_BIND#${params.codeHash}`, SK: 'META' },
          ConsistentRead: true,
        })
      );
      if (!existing.Item) return { status: 'INVALID' };
      if (existing.Item.status === 'CONSUMED') return { status: 'ALREADY_USED' };
      if (existing.Item.status === 'REVOKED') return { status: 'REVOKED' };
      if (typeof existing.Item.expiresAt === 'string' && existing.Item.expiresAt <= nowUtc) {
        return { status: 'EXPIRED' };
      }
      return { status: 'CONCURRENT_CONFLICT' };
    }
  }

  async invalidateBindingCode(codeHash: string, revokedAtIso: string): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `TG_BIND#${codeHash}`, SK: 'META' },
          UpdateExpression: 'SET #status = :revoked, revokedAt = :nowUtc',
          ConditionExpression: 'attribute_exists(PK) AND #status = :active',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':revoked': 'REVOKED',
            ':active': 'ACTIVE',
            ':nowUtc': toUtcIso(revokedAtIso),
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async linkChatJourney(chatId: string, journeyId: string, linkedAtIso: string): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `TG_CHAT#${chatId}`,
          SK: `JOURNEY#${journeyId}`,
          entityType: 'TELEGRAM_CHAT_LINK',
          journeyId,
          linkedAt: toUtcIso(linkedAtIso),
        },
      })
    );
  }

  async listJourneyIdsForChat(chatId: string): Promise<string[]> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `TG_CHAT#${chatId}`,
          ':prefix': 'JOURNEY#',
        },
        ConsistentRead: true,
      })
    );
    return (res.Items ?? [])
      .map((item) => String(item.journeyId ?? ''))
      .filter((id) => id.length > 0);
  }

  async getPollOffset(): Promise<number> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: 'TELEGRAM_POLLER', SK: 'OFFSET' },
        ConsistentRead: true,
      })
    );
    const val = res.Item?.nextOffset;
    return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : 0;
  }

  async setPollOffset(
    nextOffset: number,
    updatedAtIso: string,
    fencing?: TelegramPollerFencing
  ): Promise<void> {
    const updatedUtc = toUtcIso(updatedAtIso);
    if (fencing) {
      const fenceNow = toUtcIso(fencing.nowUtcIso);
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
                  ConditionExpression:
                    'attribute_exists(PK) AND ownerId = :ownerId AND claimToken = :claimToken AND leaseExpiresAt > :fenceNow',
                  ExpressionAttributeValues: {
                    ':ownerId': fencing.ownerId,
                    ':claimToken': fencing.claimToken,
                    ':fenceNow': fenceNow,
                  },
                },
              },
              {
                Update: {
                  TableName: this.tableName,
                  Key: { PK: 'TELEGRAM_POLLER', SK: 'OFFSET' },
                  UpdateExpression:
                    'SET entityType = :et, nextOffset = :offset, updatedAt = :updatedAt',
                  ConditionExpression: 'attribute_not_exists(nextOffset) OR nextOffset < :offset',
                  ExpressionAttributeValues: {
                    ':et': 'TELEGRAM_OFFSET',
                    ':offset': nextOffset,
                    ':updatedAt': updatedUtc,
                  },
                },
              },
            ],
          })
        );
        return;
      } catch (err) {
        const reasons = getTransactionCancellationReasons(err);
        if (reasons) {
          if (reasons[0] === 'ConditionalCheckFailed') {
            throw new PollerLeaseLostError(
              `Telegram poller lease lost while advancing offset for ${fencing.ownerId}`
            );
          }
          if (reasons[1] === 'ConditionalCheckFailed') {
            return;
          }
        }
        throw err;
      }
    }

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'OFFSET' },
          UpdateExpression: 'SET entityType = :et, nextOffset = :offset, updatedAt = :updatedAt',
          ConditionExpression: 'attribute_not_exists(nextOffset) OR nextOffset < :offset',
          ExpressionAttributeValues: {
            ':et': 'TELEGRAM_OFFSET',
            ':offset': nextOffset,
            ':updatedAt': updatedUtc,
          },
        })
      );
    } catch (err) {
      if (isConditionalFailure(err)) return;
      throw err;
    }
  }

  async claimUpdateDedupe(updateId: number, ttlEpochSeconds: number): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: `TELEGRAM_UPDATE#${updateId}`,
            SK: 'DEDUPE',
            entityType: 'TELEGRAM_UPDATE_DEDUPE',
            status: 'DONE',
            ttl: ttlEpochSeconds,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async claimUpdateForProcessing(params: {
    updateId: number;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
    ttlEpochSeconds: number;
    maxAttempts?: number;
  }): Promise<TelegramUpdateClaimResult> {
    const maxAttempts = params.maxAttempts ?? 3;
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.claimExpiresAtUtc);

    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
          UpdateExpression:
            'SET entityType = :et, updateId = :uid, #status = :proc, claimToken = :token, claimExpiresAt = :exp, updatedAt = :nowUtc, #ttl = :ttl, attempts = if_not_exists(attempts, :zero) + :one, maxAttempts = :maxA, attemptsIncrementedOnClaim = :trueVal',
          ConditionExpression:
            'attribute_not_exists(PK) OR (#status = :retry AND (attribute_not_exists(attempts) OR attempts < :maxA)) OR (#status = :proc AND claimExpiresAt <= :nowUtc AND (attribute_not_exists(attempts) OR attempts < :maxA))',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':et': 'TELEGRAM_UPDATE_DEDUPE',
            ':uid': params.updateId,
            ':proc': 'PROCESSING',
            ':retry': 'FAILED_RETRYABLE',
            ':token': params.claimToken,
            ':exp': expUtc,
            ':nowUtc': nowUtc,
            ':ttl': params.ttlEpochSeconds,
            ':zero': 0,
            ':one': 1,
            ':maxA': maxAttempts,
            ':trueVal': true,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      const attempts = Number(res.Attributes?.attempts ?? 1);
      const pendingConfirmationCount = Number(res.Attributes?.pendingConfirmationCount ?? 0);
      const pendingSinceUtc =
        typeof res.Attributes?.pendingSinceUtc === 'string'
          ? res.Attributes.pendingSinceUtc
          : undefined;
      return {
        status: 'CLAIMED',
        attempts,
        maxAttempts,
        ...(pendingConfirmationCount > 0 ? { pendingConfirmationCount } : {}),
        ...(pendingSinceUtc ? { pendingSinceUtc } : {}),
      };
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
      const existing = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
          ConsistentRead: true,
        })
      );
      const item = existing.Item as Record<string, unknown> | undefined;
      if (!item) return { status: 'CONTENDED' };
      if (item.status === 'DONE') return { status: 'ALREADY_DONE' };
      if (item.status === 'FAILED_TERMINAL') return { status: 'ALREADY_TERMINAL' };

      if (item.status === 'PENDING_CONFIRMATION') {
        const nextAttempt = typeof item.nextAttemptAt === 'string' ? item.nextAttemptAt : undefined;
        if (nextAttempt && nextAttempt > nowUtc) {
          return { status: 'CONTENDED' };
        }
        try {
          const pcRes = await this.doc.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
              UpdateExpression:
                'SET #status = :proc, claimToken = :token, claimExpiresAt = :exp, updatedAt = :nowUtc, #ttl = :ttl, maxAttempts = :maxA, attemptsIncrementedOnClaim = :falseVal, pendingConfirmationCount = if_not_exists(pendingConfirmationCount, :zero) + :one REMOVE nextAttemptAt',
              ConditionExpression:
                '#status = :pendingConfirm AND (attribute_not_exists(nextAttemptAt) OR nextAttemptAt <= :nowUtc)',
              ExpressionAttributeNames: {
                '#status': 'status',
                '#ttl': 'ttl',
              },
              ExpressionAttributeValues: {
                ':proc': 'PROCESSING',
                ':pendingConfirm': 'PENDING_CONFIRMATION',
                ':token': params.claimToken,
                ':exp': expUtc,
                ':nowUtc': nowUtc,
                ':ttl': params.ttlEpochSeconds,
                ':maxA': maxAttempts,
                ':falseVal': false,
                ':zero': 0,
                ':one': 1,
              },
              ReturnValues: 'ALL_NEW',
            })
          );
          const attempts = Number(pcRes.Attributes?.attempts ?? 0);
          const pendingConfirmationCount = Number(pcRes.Attributes?.pendingConfirmationCount ?? 1);
          const pendingSinceUtc =
            typeof pcRes.Attributes?.pendingSinceUtc === 'string'
              ? pcRes.Attributes.pendingSinceUtc
              : undefined;
          return {
            status: 'CLAIMED',
            attempts,
            maxAttempts,
            pendingConfirmationCount,
            pendingSinceUtc,
            resumedFromPendingConfirmation: true,
          };
        } catch (pcErr) {
          if (isConditionalFailure(pcErr)) return { status: 'CONTENDED' };
          throw pcErr;
        }
      }

      const attempts = typeof item.attempts === 'number' ? item.attempts : 0;
      const claimExp = typeof item.claimExpiresAt === 'string' ? item.claimExpiresAt : '';
      const retryExhausted = item.status === 'FAILED_RETRYABLE' && attempts >= maxAttempts;
      const crashExhausted =
        item.status === 'PROCESSING' &&
        claimExp.length > 0 &&
        claimExp <= nowUtc &&
        attempts >= maxAttempts;

      if (retryExhausted || crashExhausted) {
        const condParts = ['#status = :expectedStatus', 'attempts = :expectedAttempts'];
        const termValues: Record<string, unknown> = {
          ':term': 'FAILED_TERMINAL',
          ':nowUtc': nowUtc,
          ':expectedStatus': item.status,
          ':expectedAttempts': attempts,
          ':falseVal': false,
        };
        if (crashExhausted) {
          condParts.push('claimExpiresAt = :expectedClaimExp');
          termValues[':expectedClaimExp'] = claimExp;
        }

        try {
          await this.doc.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
              UpdateExpression:
                'SET #status = :term, updatedAt = :nowUtc, attemptsIncrementedOnClaim = :falseVal REMOVE claimToken, claimExpiresAt',
              ConditionExpression: condParts.join(' AND '),
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: termValues,
            })
          );
          return { status: 'ALREADY_TERMINAL' };
        } catch (termErr) {
          if (!isConditionalFailure(termErr)) throw termErr;
          const verified = await this.doc.send(
            new GetCommand({
              TableName: this.tableName,
              Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
              ConsistentRead: true,
            })
          );
          const vStatus = verified.Item?.status;
          if (vStatus === 'DONE') return { status: 'ALREADY_DONE' };
          if (vStatus === 'FAILED_TERMINAL') return { status: 'ALREADY_TERMINAL' };
          return { status: 'CONTENDED' };
        }
      }

      return { status: 'CONTENDED' };
    }
  }

  async completeUpdateProcessing(params: {
    updateId: number;
    claimToken: string;
    nowUtcIso: string;
    outcome: 'DONE' | 'FAILED_RETRYABLE' | 'FAILED_TERMINAL' | 'PENDING_CONFIRMATION';
    ttlEpochSeconds?: number;
    nextAttemptAtUtc?: string;
    pendingSinceUtc?: string;
    errorMessage?: string;
    fencing?: TelegramPollerFencing;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const cur = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
        ConsistentRead: true,
      })
    );
    const item = cur.Item as Record<string, unknown> | undefined;
    if (!item || item.status !== 'PROCESSING' || item.claimToken !== params.claimToken) {
      if (params.fencing) {
        const lease = await this.getPollerLease();
        const fenceNow = toUtcIso(params.fencing.nowUtcIso);
        if (
          !lease ||
          lease.ownerId !== params.fencing.ownerId ||
          lease.claimToken !== params.fencing.claimToken ||
          lease.leaseExpiresAt <= fenceNow
        ) {
          throw new PollerLeaseLostError(
            `Telegram poller lease lost before completing update ${params.updateId}`
          );
        }
      }
      return false;
    }

    const curAttempts = typeof item.attempts === 'number' ? item.attempts : 1;
    const maxAttempts = typeof item.maxAttempts === 'number' ? item.maxAttempts : 3;
    const incrementedOnClaim = item.attemptsIncrementedOnClaim !== false;

    let effectiveOutcome: string = params.outcome;
    let nextAttempts = curAttempts;
    if (params.outcome === 'PENDING_CONFIRMATION') {
      if (incrementedOnClaim) {
        nextAttempts = Math.max(0, curAttempts - 1);
      }
    } else {
      if (params.outcome === 'FAILED_RETRYABLE' && !incrementedOnClaim) {
        nextAttempts = curAttempts + 1;
      }
      if (params.outcome === 'FAILED_RETRYABLE' && nextAttempts >= maxAttempts) {
        effectiveOutcome = 'FAILED_TERMINAL';
      }
    }

    const setParts = [
      '#status = :outcome',
      'updatedAt = :nowUtc',
      'attempts = :nextAttempts',
      'attemptsIncrementedOnClaim = :falseVal',
    ];
    const removeParts = ['claimToken', 'claimExpiresAt'];
    const names: Record<string, string> = { '#status': 'status' };
    const values: Record<string, unknown> = {
      ':outcome': effectiveOutcome,
      ':nowUtc': nowUtc,
      ':nextAttempts': nextAttempts,
      ':falseVal': false,
      ':proc': 'PROCESSING',
      ':token': params.claimToken,
    };

    if (params.outcome === 'PENDING_CONFIRMATION') {
      const existingPendingSince =
        typeof item.pendingSinceUtc === 'string' ? item.pendingSinceUtc : undefined;
      const pendingSince =
        existingPendingSince ?? (params.pendingSinceUtc ? toUtcIso(params.pendingSinceUtc) : nowUtc);
      const nextAttemptAt = params.nextAttemptAtUtc ? toUtcIso(params.nextAttemptAtUtc) : nowUtc;
      setParts.push('pendingSinceUtc = :pendingSince', 'nextAttemptAt = :nextAttemptAt');
      values[':pendingSince'] = pendingSince;
      values[':nextAttemptAt'] = nextAttemptAt;
    } else {
      removeParts.push('nextAttemptAt');
    }

    if (params.ttlEpochSeconds !== undefined) {
      setParts.push('#ttl = :ttl');
      names['#ttl'] = 'ttl';
      values[':ttl'] = params.ttlEpochSeconds;
    }
    if (params.errorMessage !== undefined) {
      setParts.push('lastError = :err');
      values[':err'] = params.errorMessage;
    }

    const updateSpec = {
      TableName: this.tableName,
      Key: { PK: `TELEGRAM_UPDATE#${params.updateId}`, SK: 'DEDUPE' },
      UpdateExpression: `SET ${setParts.join(', ')} REMOVE ${removeParts.join(', ')}`,
      ConditionExpression: 'attribute_exists(PK) AND #status = :proc AND claimToken = :token',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    };

    if (params.fencing) {
      const fenceNow = toUtcIso(params.fencing.nowUtcIso);
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
                  ConditionExpression:
                    'attribute_exists(PK) AND ownerId = :ownerId AND claimToken = :leaseToken AND leaseExpiresAt > :fenceNow',
                  ExpressionAttributeValues: {
                    ':ownerId': params.fencing.ownerId,
                    ':leaseToken': params.fencing.claimToken,
                    ':fenceNow': fenceNow,
                  },
                },
              },
              { Update: updateSpec },
            ],
          })
        );
        return true;
      } catch (err) {
        const reasons = getTransactionCancellationReasons(err);
        if (reasons) {
          if (reasons[0] === 'ConditionalCheckFailed') {
            throw new PollerLeaseLostError(
              `Telegram poller lease lost while completing update ${params.updateId}`
            );
          }
          if (reasons[1] === 'ConditionalCheckFailed') {
            return false;
          }
        }
        throw err;
      }
    }

    try {
      await this.doc.send(new UpdateCommand(updateSpec));
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async getPollerLease(): Promise<TelegramPollerLease | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return null;
    const item = res.Item as Record<string, unknown>;
    if (
      typeof item.ownerId !== 'string' ||
      typeof item.claimToken !== 'string' ||
      typeof item.leaseExpiresAt !== 'string'
    ) {
      return null;
    }
    return {
      ownerId: item.ownerId,
      claimToken: item.claimToken,
      acquiredAt: String(item.acquiredAt ?? item.updatedAt ?? ''),
      leaseExpiresAt: item.leaseExpiresAt,
      updatedAt: String(item.updatedAt ?? ''),
    };
  }

  async claimPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.leaseExpiresAtUtc);
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
          UpdateExpression:
            'SET entityType = :et, ownerId = :ownerId, claimToken = :token, leaseExpiresAt = :exp, updatedAt = :nowUtc, acquiredAt = :nowUtc',
          ConditionExpression:
            'attribute_not_exists(PK) OR leaseExpiresAt <= :nowUtc OR (ownerId = :ownerId AND claimToken = :token)',
          ExpressionAttributeValues: {
            ':et': 'TELEGRAM_POLLER_LEASE',
            ':ownerId': params.ownerId,
            ':token': params.claimToken,
            ':exp': expUtc,
            ':nowUtc': nowUtc,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async renewPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.leaseExpiresAtUtc);
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
          UpdateExpression: 'SET leaseExpiresAt = :exp, updatedAt = :nowUtc',
          ConditionExpression:
            'attribute_exists(PK) AND ownerId = :ownerId AND claimToken = :token AND leaseExpiresAt > :nowUtc',
          ExpressionAttributeValues: {
            ':ownerId': params.ownerId,
            ':token': params.claimToken,
            ':exp': expUtc,
            ':nowUtc': nowUtc,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async releasePollerLease(params: {
    ownerId: string;
    claimToken: string;
  }): Promise<boolean> {
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { PK: 'TELEGRAM_POLLER', SK: 'LEASE' },
          ConditionExpression:
            'attribute_exists(PK) AND ownerId = :ownerId AND claimToken = :token',
          ExpressionAttributeValues: {
            ':ownerId': params.ownerId,
            ':token': params.claimToken,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }
}

export class DynamoAlternativesCacheRepo implements AlternativesCacheRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  private cachePk(cacheKey: string): string {
    return `ALTS#${cacheKey}`;
  }

  private claimPk(claimKey: string): string {
    return `ALTS_CLAIM#${claimKey}`;
  }

  async get(
    cacheKey: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<AlternativesCacheEntry | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: this.cachePk(cacheKey), SK: 'LATEST' },
        ConsistentRead: true,
      })
    );
    const item = res.Item;
    if (!item || !item.entry) return null;
    const entry = item.entry as AlternativesCacheEntry;
    const exp = typeof item.expiresAtEpoch === 'number' ? item.expiresAtEpoch : entry.expiresAtEpochSeconds;
    const ttl = typeof item.ttl === 'number' ? item.ttl : entry.ttlEpochSeconds;
    if (exp <= nowEpochSeconds || ttl <= nowEpochSeconds) {
      return null;
    }
    return entry;
  }

  async put(
    entry: AlternativesCacheEntry,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    const fetchedAtUtc = toUtcIso(entry.fetchedAt);
    const itemPayload: Record<string, unknown> = {
      PK: this.cachePk(entry.cacheKey),
      SK: 'LATEST',
      entityType: 'ALTS_CACHE',
      dataLabel: entry.dataLabel,
      fromStation: entry.fromStation,
      toStation: entry.toStation,
      boardingDate: entry.boardingDate,
      variant: entry.variant,
      fetchedAtUtc,
      expiresAtEpoch: entry.expiresAtEpochSeconds,
      ttl: entry.ttlEpochSeconds,
      entry,
    };

    const sizeBytes = Buffer.byteLength(JSON.stringify(itemPayload), 'utf8');
    if (sizeBytes > 350_000) {
      throw new Error(`Alternatives cache entry exceeds safe DynamoDB limit (${sizeBytes} bytes).`);
    }

    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: itemPayload,
          ConditionExpression:
            'attribute_not_exists(PK) OR fetchedAtUtc < :newFetchedAtUtc OR (attribute_exists(expiresAtEpoch) AND expiresAtEpoch <= :nowEpoch)',
          ExpressionAttributeValues: {
            ':newFetchedAtUtc': fetchedAtUtc,
            ':nowEpoch': nowEpochSeconds,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async tryClaimRefresh(params: {
    claimKey: string;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
    minCooldownSeconds: number;
  }): Promise<AlternativesCooldownClaimResult> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const claimExpUtc = toUtcIso(params.claimExpiresAtUtc);
    const nowEpoch = Math.floor(Date.parse(nowUtc) / 1000);
    const ttl = nowEpoch + Math.max(3600, params.minCooldownSeconds + 300);

    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: this.claimPk(params.claimKey), SK: 'STATE' },
          UpdateExpression:
            'SET entityType = :et, claimToken = :token, claimExpiresAtUtc = :claimExp, updatedAt = :nowUtc, #ttl = :ttl',
          ConditionExpression:
            'attribute_not_exists(PK) OR ((attribute_not_exists(nextAllowedRefreshAtUtc) OR nextAllowedRefreshAtUtc <= :nowUtc) AND (attribute_not_exists(claimExpiresAtUtc) OR claimExpiresAtUtc <= :nowUtc))',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':et': 'ALTS_REFRESH_CLAIM',
            ':token': params.claimToken,
            ':claimExp': claimExpUtc,
            ':nowUtc': nowUtc,
            ':ttl': ttl,
          },
        })
      );
      return { acquired: true, reason: 'ACQUIRED' };
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
      const cur = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: this.claimPk(params.claimKey), SK: 'STATE' },
          ConsistentRead: true,
        })
      );
      const nextAllowed =
        typeof cur.Item?.nextAllowedRefreshAtUtc === 'string'
          ? cur.Item.nextAllowedRefreshAtUtc
          : undefined;
      if (nextAllowed && nextAllowed > nowUtc) {
        return {
          acquired: false,
          reason: 'COOLDOWN_ACTIVE',
          nextAllowedRefreshAt: nextAllowed,
        };
      }
      return { acquired: false, reason: 'IN_FLIGHT_CONFLICT' };
    }
  }

  async completeRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
    nowUtcIso: string;
    nextAllowedRefreshAtUtc: string;
    ttlEpochSeconds: number;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const nextAllowedUtc = toUtcIso(params.nextAllowedRefreshAtUtc);
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: this.claimPk(params.claimKey), SK: 'STATE' },
          UpdateExpression:
            'SET nextAllowedRefreshAtUtc = :nextAllowed, updatedAt = :nowUtc, #ttl = :ttl REMOVE claimToken, claimExpiresAtUtc',
          ConditionExpression: 'attribute_exists(PK) AND claimToken = :token',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':nextAllowed': nextAllowedUtc,
            ':nowUtc': nowUtc,
            ':ttl': params.ttlEpochSeconds,
            ':token': params.claimToken,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async releaseRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
  }): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: this.claimPk(params.claimKey), SK: 'STATE' },
          UpdateExpression: 'REMOVE claimToken, claimExpiresAtUtc',
          ConditionExpression: 'attribute_exists(PK) AND claimToken = :token',
          ExpressionAttributeValues: {
            ':token': params.claimToken,
          },
        })
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }
}

function isTransactionConflictError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { name?: string }).name === 'TransactionConflictException') return true;
  const reasons = getTransactionCancellationReasons(err);
  return Boolean(reasons && reasons.includes('TransactionConflict'));
}

export class DynamoProofCampaignRepo implements ProofCampaignRepo {
  private readonly budgetRepo: DynamoBudgetRepo;

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {
    this.budgetRepo = new DynamoBudgetRepo(doc, tableName);
  }

  private normalizeCampaignKey(campaignKey = 'B4'): string {
    return campaignKey.trim().toUpperCase() || 'B4';
  }

  private campaignKeyObj(campaignKey = 'B4') {
    return { PK: `PROOF_CAMPAIGN#${this.normalizeCampaignKey(campaignKey)}`, SK: 'META' };
  }

  private budgetKeyObj(cycleKey: string) {
    return { PK: `BUDGET#${cycleKey.trim()}`, SK: 'RAILRADAR' };
  }

  private toRecord(item: Record<string, unknown>, expectedKey = 'B4'): ProofCampaignRecord {
    return validatePersistedCampaignRecord(item, expectedKey);
  }

  async get(campaignKey = 'B4'): Promise<ProofCampaignRecord | null> {
    const key = this.normalizeCampaignKey(campaignKey);
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.campaignKeyObj(key),
        ConsistentRead: true,
      })
    );
    return res.Item ? this.toRecord(res.Item as Record<string, unknown>, key) : null;
  }

  async begin(params: {
    campaignKey?: string;
    runId: string;
    cap: number;
    cycleKey: string;
    budgetLimit: number;
    reserveFloor: number;
    nowUtcIso: string;
  }): Promise<{ campaign: ProofCampaignRecord; budgetState: BudgetState }> {
    const key = this.normalizeCampaignKey(params.campaignKey);
    const runId = params.runId.trim();
    if (!runId) {
      throw new Error('Campaign runId must be a non-empty string.');
    }
    if (!Number.isInteger(params.cap) || params.cap < 1 || params.cap > B4_PROOF_MAX_CAP) {
      throw new Error(`Campaign cap must be an integer between 1 and ${B4_PROOF_MAX_CAP}.`);
    }

    const existingRawRes = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.campaignKeyObj(key),
        ConsistentRead: true,
      })
    );
    const existingRaw = (existingRawRes.Item as Record<string, unknown> | undefined) ?? null;

    const budgetState = await this.budgetRepo.get(
      params.cycleKey,
      params.budgetLimit,
      params.reserveFloor
    );
    if (!budgetState.isSynced) {
      throw new Error(`Budget cycle "${params.cycleKey}" is not synchronized yet.`);
    }
    if (budgetState.reserveFloor < DEFAULT_RESERVE_FLOOR) {
      throw new Error(
        `Budget reserveFloor (${budgetState.reserveFloor}) is below minimum ${DEFAULT_RESERVE_FLOOR}.`
      );
    }
    if (budgetState.usableRemaining <= 0) {
      throw new Error(
        `Budget cycle "${params.cycleKey}" has 0 usable remaining requests (reserve floor protected).`
      );
    }

    const reopen = resolveCampaignReopenCounters({
      existing: existingRaw,
      campaignKey: key,
      requestedCap: params.cap,
      requestedCycleKey: params.cycleKey,
      currentBudgetUsed: budgetState.used,
    });

    const nowUtc = toUtcIso(params.nowUtcIso);
    const effectiveLimit = budgetState.effectiveLimit;
    const campaign: ProofCampaignRecord = {
      campaignKey: key,
      runId,
      status: 'OPEN',
      cap: params.cap,
      usedAttempts: reopen.usedAttempts,
      cycleKey: params.cycleKey,
      baselineMonthlyUsed: reopen.baselineMonthlyUsed,
      budgetLimit: budgetState.providerLimit,
      reserveFloor: budgetState.reserveFloor,
      byPath: reopen.byPath,
      startedAtUtc: nowUtc,
      updatedAtUtc: nowUtc,
    };

    const putItem = reopen.priorRecord
      ? {
          TableName: this.tableName,
          Item: {
            ...this.campaignKeyObj(key),
            entityType: 'PROOF_CAMPAIGN',
            ...campaign,
          },
          ConditionExpression:
            'attribute_exists(PK) AND #status = :closedStatus AND runId = :prevRunId AND cycleKey = :prevCycleKey AND usedAttempts = :prevUsedAttempts',
          ExpressionAttributeNames: {
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':closedStatus': 'CLOSED',
            ':prevRunId': reopen.priorRecord.runId,
            ':prevCycleKey': reopen.priorRecord.cycleKey,
            ':prevUsedAttempts': reopen.priorRecord.usedAttempts,
          },
        }
      : {
          TableName: this.tableName,
          Item: {
            ...this.campaignKeyObj(key),
            entityType: 'PROOF_CAMPAIGN',
            ...campaign,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        };

    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.tableName,
                Key: this.budgetKeyObj(params.cycleKey),
                ConditionExpression:
                  'attribute_exists(PK) AND isSynced = :trueVal AND #reserveFloor >= :minReserve AND #used = :expectedUsed AND ((attribute_exists(effectiveLimit) AND #used < effectiveLimit) OR (attribute_not_exists(effectiveLimit) AND #used < :effectiveLimit))',
                ExpressionAttributeNames: {
                  '#used': 'used',
                  '#reserveFloor': 'reserveFloor',
                },
                ExpressionAttributeValues: {
                  ':trueVal': true,
                  ':minReserve': DEFAULT_RESERVE_FLOOR,
                  ':expectedUsed': budgetState.used,
                  ':effectiveLimit': effectiveLimit,
                },
              },
            },
            {
              Put: putItem,
            },
          ],
        })
      );
      return { campaign, budgetState };
    } catch (err) {
      const reasons = getTransactionCancellationReasons(err);
      if (reasons) {
        if (reasons[1] === 'ConditionalCheckFailed') {
          throw new Error(
            `Proof campaign "${key}" changed concurrently or is already OPEN.`
          );
        }
        if (reasons[0] === 'ConditionalCheckFailed') {
          throw new Error(
            `Budget cycle "${params.cycleKey}" changed or failed reserve/sync precondition while starting proof campaign.`
          );
        }
      }
      throw err;
    }
  }

  async end(params: {
    campaignKey?: string;
    runId?: string;
    nowUtcIso: string;
    endReason?: string;
  }): Promise<ProofCampaignRecord | null> {
    const key = this.normalizeCampaignKey(params.campaignKey);
    const existing = await this.get(key);
    if (!existing) return null;
    if (params.runId && existing.runId !== params.runId.trim()) {
      throw new Error(
        `Campaign runId mismatch on end: expected "${existing.runId}", got "${params.runId}".`
      );
    }
    if (existing.status === 'CLOSED') {
      return existing;
    }

    const nowUtc = toUtcIso(params.nowUtcIso);
    const reason = params.endReason?.trim() || 'COMPLETED';
    try {
      const exprNames: Record<string, string> = { '#status': 'status' };
      const exprValues: Record<string, unknown> = {
        ':closed': 'CLOSED',
        ':open': 'OPEN',
        ':nowUtc': nowUtc,
        ':reason': reason,
      };
      let cond = 'attribute_exists(PK) AND #status = :open';
      if (params.runId) {
        cond += ' AND runId = :runId';
        exprValues[':runId'] = params.runId.trim();
      }
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: this.campaignKeyObj(key),
          UpdateExpression:
            'SET #status = :closed, endedAtUtc = :nowUtc, updatedAtUtc = :nowUtc, endReason = :reason',
          ConditionExpression: cond,
          ExpressionAttributeNames: exprNames,
          ExpressionAttributeValues: exprValues,
          ReturnValues: 'ALL_NEW',
        })
      );
      return res.Attributes ? this.toRecord(res.Attributes as Record<string, unknown>) : existing;
    } catch (err) {
      if (isConditionalFailure(err)) {
        const after = await this.get(key);
        if (after && after.status === 'CLOSED') {
          if (params.runId && after.runId !== params.runId.trim()) {
            throw new Error(
              `Campaign runId mismatch on end: expected "${after.runId}", got "${params.runId}".`
            );
          }
          return after;
        }
      }
      throw err;
    }
  }

  async tryConsumeWithBudget(params: {
    campaignKey?: string;
    expectedRunId?: string;
    cycleKey: string;
    limit: number;
    reserveFloor: number;
    category: ProofRequestCategory;
    nowUtcIso: string;
  }): Promise<{
    allowed: boolean;
    reason?: string;
    budgetState: BudgetState;
    campaign: ProofCampaignRecord | null;
  }> {
    const key = this.normalizeCampaignKey(params.campaignKey);
    const nowUtc = toUtcIso(params.nowUtcIso);
    const effectiveReserveFloor = Math.max(DEFAULT_RESERVE_FLOOR, params.reserveFloor);

    const evaluateRejection = (
      budget: BudgetState,
      campaign: ProofCampaignRecord | null
    ): string | null => {
      if (!campaign) return 'PROOF_CAMPAIGN_MISSING';
      if (campaign.status !== 'OPEN') return 'PROOF_CAMPAIGN_CLOSED';
      if (params.expectedRunId && campaign.runId !== params.expectedRunId.trim()) {
        return 'PROOF_CAMPAIGN_RUN_ID_MISMATCH';
      }
      if (campaign.cycleKey !== params.cycleKey) return 'PROOF_CAMPAIGN_CYCLE_MISMATCH';
      if (!budget.isSynced) return 'BUDGET_UNSYNCED';
      if (budget.reserveFloor < DEFAULT_RESERVE_FLOOR || params.reserveFloor < DEFAULT_RESERVE_FLOOR) {
        return 'BUDGET_RESERVE_VIOLATED';
      }
      if (budget.used < campaign.baselineMonthlyUsed) return 'BUDGET_BASELINE_RESET';
      if (budget.usableRemaining <= 0) return 'MONTHLY_BUDGET_EXHAUSTED';
      if (!Number.isInteger(campaign.cap) || campaign.cap < 1 || campaign.cap > B4_PROOF_MAX_CAP) {
        return 'PROOF_CAMPAIGN_INVALID_CAP';
      }
      if (campaign.usedAttempts >= campaign.cap || campaign.usedAttempts >= B4_PROOF_MAX_CAP) {
        return 'PROOF_CAMPAIGN_CAP_REACHED';
      }
      return null;
    };

    const maxConflictRetries = 8;
    for (let attempt = 0; attempt <= maxConflictRetries; attempt++) {
      const [budget, campaign] = await Promise.all([
        this.budgetRepo.get(params.cycleKey, params.limit, effectiveReserveFloor),
        this.get(key),
      ]);

      const rejection = evaluateRejection(budget, campaign);
      if (rejection || !campaign) {
        return {
          allowed: false,
          reason: rejection ?? 'PROOF_CAMPAIGN_MISSING',
          budgetState: budget,
          campaign,
        };
      }

      const activeEffectiveLimit = Math.max(0, budget.providerLimit - budget.reserveFloor);
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: this.budgetKeyObj(params.cycleKey),
                  UpdateExpression: 'SET #used = #used + :one, updatedAt = :nowUtc',
                  ConditionExpression:
                    'attribute_exists(PK) AND isSynced = :trueVal AND #reserveFloor >= :minReserve AND #used >= :baselineUsed AND ((attribute_exists(effectiveLimit) AND #used < effectiveLimit) OR (attribute_not_exists(effectiveLimit) AND #used < :effectiveLimit))',
                  ExpressionAttributeNames: {
                    '#used': 'used',
                    '#reserveFloor': 'reserveFloor',
                  },
                  ExpressionAttributeValues: {
                    ':one': 1,
                    ':nowUtc': nowUtc,
                    ':trueVal': true,
                    ':minReserve': DEFAULT_RESERVE_FLOOR,
                    ':baselineUsed': campaign.baselineMonthlyUsed,
                    ':effectiveLimit': activeEffectiveLimit,
                  },
                },
              },
              {
                Update: {
                  TableName: this.tableName,
                  Key: this.campaignKeyObj(key),
                  UpdateExpression:
                    'SET usedAttempts = usedAttempts + :one, lastCategory = :catStr, updatedAtUtc = :nowUtc, byPath.#catAttr = if_not_exists(byPath.#catAttr, :zero) + :one',
                  ConditionExpression:
                    'attribute_exists(PK) AND #status = :openStatus AND runId = :runId AND cycleKey = :cycleKey AND #cap <= :maxB4Cap AND usedAttempts < #cap AND usedAttempts < :maxB4Cap',
                  ExpressionAttributeNames: {
                    '#status': 'status',
                    '#cap': 'cap',
                    '#catAttr': params.category,
                  },
                  ExpressionAttributeValues: {
                    ':one': 1,
                    ':zero': 0,
                    ':catStr': params.category,
                    ':nowUtc': nowUtc,
                    ':openStatus': 'OPEN',
                    ':runId': params.expectedRunId?.trim() || campaign.runId,
                    ':cycleKey': params.cycleKey,
                    ':maxB4Cap': B4_PROOF_MAX_CAP,
                  },
                },
              },
            ],
          })
        );

        const nextBudgetState = buildBudgetState({
          cycleKey: params.cycleKey,
          used: budget.used + 1,
          limit: budget.providerLimit,
          reserveFloor: budget.reserveFloor,
          lastSyncedAt: budget.lastSyncedAt,
          isSynced: budget.isSynced,
        });
        const nextCampaign: ProofCampaignRecord = {
          ...campaign,
          usedAttempts: campaign.usedAttempts + 1,
          lastCategory: params.category,
          updatedAtUtc: nowUtc,
          byPath: {
            ...campaign.byPath,
            [params.category]: (campaign.byPath[params.category] ?? 0) + 1,
          },
        };
        return {
          allowed: true,
          budgetState: nextBudgetState,
          campaign: nextCampaign,
        };
      } catch (err) {
        const reasons = getTransactionCancellationReasons(err);
        if (isTransactionConflictError(err)) {
          if (attempt < maxConflictRetries) {
            await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 15)));
            continue;
          }
        }
        if (reasons || isConditionalFailure(err)) {
          const [afterBudget, afterCampaign] = await Promise.all([
            this.budgetRepo.get(params.cycleKey, params.limit, effectiveReserveFloor),
            this.get(key),
          ]);
          const postReason =
            evaluateRejection(afterBudget, afterCampaign) ??
            (reasons?.[0] === 'ConditionalCheckFailed'
              ? 'MONTHLY_BUDGET_CONFLICT'
              : reasons?.[1] === 'ConditionalCheckFailed'
                ? 'PROOF_CAMPAIGN_CAP_REACHED'
                : 'PROOF_TX_CONTENTION');
          if (
            reasons &&
            (reasons[0] === 'TransactionConflict' || reasons[1] === 'TransactionConflict') &&
            attempt < maxConflictRetries
          ) {
            await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 15)));
            continue;
          }
          return {
            allowed: false,
            reason: postReason,
            budgetState: afterBudget,
            campaign: afterCampaign,
          };
        }
        throw err;
      }
    }

    const [finalBudget, finalCampaign] = await Promise.all([
      this.budgetRepo.get(params.cycleKey, params.limit, effectiveReserveFloor),
      this.get(key),
    ]);
    return {
      allowed: false,
      reason: evaluateRejection(finalBudget, finalCampaign) ?? 'PROOF_TX_CONTENTION',
      budgetState: finalBudget,
      campaign: finalCampaign,
    };
  }
}

export function createDynamoRepos(
  doc: DynamoDBDocumentClient,
  tableName = 'FogMode'
): RepoBundle {
  return {
    journeys: new DynamoJourneyRepo(doc, tableName),
    snapshots: new DynamoSnapshotRepo(doc, tableName),
    risks: new DynamoRiskRepo(doc, tableName),
    notifications: new DynamoNotificationRepo(doc, tableName),
    ack: new DynamoAckRepo(doc, tableName),
    budget: new DynamoBudgetRepo(doc, tableName),
    proofCampaign: new DynamoProofCampaignRepo(doc, tableName),
    watchdog: new DynamoWatchdogRepo(doc, tableName),
    ticks: new DynamoTickDedupeRepo(doc, tableName),
    telegram: new DynamoTelegramRepo(doc, tableName),
    alternativesCache: new DynamoAlternativesCacheRepo(doc, tableName),
  };
}
