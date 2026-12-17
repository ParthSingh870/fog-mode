import { randomUUID } from 'node:crypto';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ENGINE_CONFIG } from '../../shared/engine/config';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type AlertState,
  type BudgetRepo,
  type BudgetState,
  type CommitTickEvaluationParams,
  type CommitTickEvaluationResult,
  type DataLabel,
  type Journey,
  type JourneyRepo,
  type JourneyStatus,
  type NotificationRecord,
  type NotificationRepo,
  type RiskEvaluation,
  type RiskHistoryEntry,
  type RiskRepo,
  type SnapshotRepo,
  type TickDedupeRepo,
  type TrainSnapshot,
  type WatchdogRepo,
  type WatchdogState,
} from '../../shared/types';
import type { RepoBundle } from './inMemoryRepo';
import { toUtcIso } from './timeUtils';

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
      setClauses.push('#status = :status');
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
        setClauses.push('#status = :status');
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

      return [journeyUpdateItem, riskPutItem, tickPutItem];
    };

    const initialNowIso = params.resolveCommitNowIso
      ? params.resolveCommitNowIso()
      : params.commitNowIso;
    const initialIntentStatus: RiskHistoryEntry['notificationIntentStatus'] =
      params.notificationIntent ? 'PERSISTED_CLAIMED' : 'NONE';
    const baseItems = buildCoreItems(initialNowIso, initialIntentStatus);
    const items = params.notificationIntent
      ? [
          ...baseItems,
          {
            Put: {
              TableName: this.tableName,
              Item: {
                PK: journeyPk(params.journeyId),
                SK: `NOTIF#${params.notificationIntent.level}#${params.notificationIntent.episode}`,
                entityType: 'NOTIFICATION',
                ...params.notificationIntent,
              },
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
        ]
      : baseItems;

    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
      return {
        committed: true,
        notificationClaimed: Boolean(params.notificationIntent),
        notificationAlreadyExists: false,
      };
    } catch (err) {
      const reasons = getTransactionCancellationReasons(err);
      if (!reasons) throw err;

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

      // If only pre-existing notification claim caused conflict, rebuild items with fresh clock
      // and ALREADY_EXISTS history status, then retry the 3-item core commit.
      if (
        params.notificationIntent &&
        reasons[3] === 'ConditionalCheckFailed' &&
        reasons[0] === 'None' &&
        reasons[1] === 'None' &&
        reasons[2] === 'None'
      ) {
        const retryNowIso = params.resolveCommitNowIso
          ? params.resolveCommitNowIso()
          : params.commitNowIso;
        const retryItems = buildCoreItems(retryNowIso, 'ALREADY_EXISTS');
        try {
          await this.doc.send(new TransactWriteCommand({ TransactItems: retryItems }));
          return {
            committed: true,
            notificationClaimed: false,
            notificationAlreadyExists: true,
          };
        } catch (retryErr) {
          const retryReasons = getTransactionCancellationReasons(retryErr);
          if (!retryReasons) throw retryErr;
          if (retryReasons[0] === 'ConditionalCheckFailed') {
            return {
              committed: false,
              reason: 'LEASE_LOST_OR_EXPIRED',
              notificationClaimed: false,
              notificationAlreadyExists: false,
            };
          }
          if (retryReasons[2] === 'ConditionalCheckFailed') {
            await this.releaseLease(params.journeyId, params.leaseToken);
            return {
              committed: false,
              reason: 'DUPLICATE_TICK',
              notificationClaimed: false,
              notificationAlreadyExists: false,
            };
          }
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
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':level': level,
            ':ackedAt': ackedAtIso,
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

  async stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: journeyPk(journeyId), SK: 'META' },
          UpdateExpression:
            'SET #status = :stopped, updatedAt = :stoppedAt REMOVE gsi1pk, gsi1sk',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':stopped': 'STOPPED',
            ':stoppedAt': stoppedAtIso,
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
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: {
            ':chatId': chatId,
            ':updatedAt': updatedAtIso,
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
}

export class DynamoNotificationRepo implements NotificationRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  private sk(level: NotificationRecord['level'], episode: string): string {
    return `NOTIF#${level}#${episode}`;
  }

  async claim(record: NotificationRecord): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: journeyPk(record.journeyId),
            SK: this.sk(record.level, record.episode),
            entityType: 'NOTIFICATION',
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

  async markSent(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    sentAtIso: string
  ): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: journeyPk(journeyId), SK: this.sk(level, episode) },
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
        Key: { PK: journeyPk(journeyId), SK: this.sk(level, episode) },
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
        Key: { PK: journeyPk(journeyId), SK: this.sk(level, episode) },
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
      })
    );
    return (res.Items ?? []).map((item) => {
      const { PK: _pk, SK: _sk, entityType: _et, ...rest } = item as Record<string, unknown>;
      return rest as unknown as NotificationRecord;
    });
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

  async tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: { requireSynced?: boolean }
  ): Promise<{ allowed: boolean; state: BudgetState }> {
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
            TableName: this.tableName,
            Key: this.key(cycleKey),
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
              ':effectiveLimit': effectiveLimit,
              ':updatedAt': new Date().toISOString(),
            },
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
          TableName: this.tableName,
          Key: this.key(cycleKey),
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
            ':limit': activeLimit,
            ':reserveFloor': activeReserve,
            ':falseVal': false,
            ':effectiveLimit': effectiveLimit,
            ':updatedAt': new Date().toISOString(),
          },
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

export function createDynamoRepos(
  doc: DynamoDBDocumentClient,
  tableName = 'FogMode'
): RepoBundle {
  return {
    journeys: new DynamoJourneyRepo(doc, tableName),
    snapshots: new DynamoSnapshotRepo(doc, tableName),
    risks: new DynamoRiskRepo(doc, tableName),
    notifications: new DynamoNotificationRepo(doc, tableName),
    budget: new DynamoBudgetRepo(doc, tableName),
    watchdog: new DynamoWatchdogRepo(doc, tableName),
    ticks: new DynamoTickDedupeRepo(doc, tableName),
  };
}
