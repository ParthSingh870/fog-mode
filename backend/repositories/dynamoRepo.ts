import { randomUUID } from 'node:crypto';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type {
  AlertState,
  BudgetRepo,
  BudgetState,
  DataLabel,
  Journey,
  JourneyRepo,
  JourneyStatus,
  NotificationRecord,
  NotificationRepo,
  RiskEvaluation,
  RiskHistoryEntry,
  RiskRepo,
  SnapshotRepo,
  TrainSnapshot,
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

function journeyPk(journeyId: string): string {
  return `JOURNEY#${journeyId.trim()}`;
}

function stripJourneyKeys(item: Record<string, unknown>): Journey {
  const { PK: _pk, SK: _sk, gsi1pk: _g1, gsi1sk: _g2, entityType: _et, ...rest } = item;
  return rest as unknown as Journey;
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
        ScanIndexForward: true,
        Limit: limit,
      })
    );
    return (res.Items ?? []).map((item) => stripJourneyKeys(item as Record<string, unknown>));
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

  async updateAfterEvaluation(
    journeyId: string,
    updates: {
      leaseToken: string;
      nowIso: string;
      alertState: AlertState;
      lastRisk: RiskEvaluation;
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
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<TrainSnapshot | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: this.pk(label, trainNumber, startDate), SK: 'LATEST' },
        ConsistentRead: true,
      })
    );
    if (!res.Item) return null;

    const ttl = res.Item.ttl as number | undefined;
    if (typeof ttl === 'number' && ttl <= nowEpochSeconds) {
      return null;
    }
    return res.Item.snapshot as TrainSnapshot;
  }

  async put(snapshot: TrainSnapshot, ttlEpochSeconds: number): Promise<boolean> {
    const sourceUpdatedAtUtc = toUtcIso(snapshot.sourceUpdatedAt);
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: this.pk(snapshot.label, snapshot.trainNumber, snapshot.startDate),
            SK: 'LATEST',
            entityType: 'SNAPSHOT',
            sourceUpdatedAtUtc,
            fetchedAtUtc: toUtcIso(snapshot.fetchedAt),
            ttl: ttlEpochSeconds,
            snapshot,
          },
          ConditionExpression:
            'attribute_not_exists(PK) OR sourceUpdatedAtUtc < :newUpdatedAtUtc',
          ExpressionAttributeValues: {
            ':newUpdatedAtUtc': sourceUpdatedAtUtc,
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

export class DynamoRiskRepo implements RiskRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  async append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void> {
    const evaluatedAtUtc = toUtcIso(entry.evaluatedAt);
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: journeyPk(entry.journeyId),
          SK: `RISK#${evaluatedAtUtc}`,
          entityType: 'RISK_HISTORY',
          ttl: ttlEpochSeconds,
          entry,
        },
      })
    );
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

  async get(cycleKey: string, limit = 500, reserveFloor = 50): Promise<BudgetState> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: this.key(cycleKey),
        ConsistentRead: true,
      })
    );
    const used = typeof res.Item?.used === 'number' ? res.Item.used : 0;
    const effectiveLimit = Math.max(0, limit - reserveFloor);
    return {
      cycleKey,
      used,
      limit,
      reserveFloor,
      effectiveLimit,
      remaining: Math.max(0, effectiveLimit - used),
    };
  }

  async tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number
  ): Promise<{ allowed: boolean; state: BudgetState }> {
    const effectiveLimit = Math.max(0, limit - reserveFloor);
    if (effectiveLimit <= 0) {
      const state = await this.get(cycleKey, limit, reserveFloor);
      return { allowed: false, state };
    }

    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: this.key(cycleKey),
          UpdateExpression:
            'SET #used = if_not_exists(#used, :zero) + :one, #limit = :limit, #reserveFloor = :reserveFloor, updatedAt = :updatedAt',
          ConditionExpression:
            '(attribute_not_exists(#used) AND :effectiveLimit > :zero) OR #used < :effectiveLimit',
          ExpressionAttributeNames: {
            '#used': 'used',
            '#limit': 'limit',
            '#reserveFloor': 'reserveFloor',
          },
          ExpressionAttributeValues: {
            ':zero': 0,
            ':one': 1,
            ':limit': limit,
            ':reserveFloor': reserveFloor,
            ':effectiveLimit': effectiveLimit,
            ':updatedAt': new Date().toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        })
      );

      const used = typeof res.Attributes?.used === 'number' ? res.Attributes.used : 1;
      return {
        allowed: true,
        state: {
          cycleKey,
          used,
          limit,
          reserveFloor,
          effectiveLimit,
          remaining: Math.max(0, effectiveLimit - used),
        },
      };
    } catch (err) {
      if (isConditionalFailure(err)) {
        const state = await this.get(cycleKey, limit, reserveFloor);
        return { allowed: false, state };
      }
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
  };
}
