import { randomUUID } from 'node:crypto';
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
import { toUtcIso } from './timeUtils';

function clone<T>(value: T): T {
  return structuredClone(value);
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

export class InMemoryJourneyRepo implements JourneyRepo {
  private readonly store = new Map<string, Journey>();

  constructor(
    private readonly siblings?: {
      risks?: RiskRepo;
      notifications?: NotificationRepo;
      ticks?: TickDedupeRepo;
    }
  ) {}

  async create(journey: Journey): Promise<void> {
    if (this.store.has(journey.journeyId)) {
      throw new Error(`Journey already exists: ${journey.journeyId}`);
    }
    this.store.set(journey.journeyId, clone(journey));
  }

  async getById(journeyId: string): Promise<Journey | null> {
    const item = this.store.get(journeyId);
    return item ? clone(item) : null;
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
    const nowMs = Date.parse(nowIso);
    const allDue: Journey[] = [];
    for (const j of this.store.values()) {
      if (j.status !== 'ACTIVE') continue;
      if (Date.parse(j.nextCheckAt) <= nowMs) {
        allDue.push(clone(j));
      }
    }
    allDue.sort((a, b) => Date.parse(a.nextCheckAt) - Date.parse(b.nextCheckAt));
    const startIdx = cursor ? Number(cursor) : 0;
    const items = allDue.slice(startIdx, startIdx + limit);
    const nextIdx = startIdx + items.length;
    return {
      items,
      nextCursor: nextIdx < allDue.length ? String(nextIdx) : undefined,
    };
  }

  async claimLease(
    journeyId: string,
    owner: string,
    nowIso: string,
    leaseUntilIso: string
  ): Promise<string | null> {
    const j = this.store.get(journeyId);
    if (!j || j.status !== 'ACTIVE') return null;
    const nowMs = Date.parse(nowIso);
    if (Date.parse(j.nextCheckAt) > nowMs) return null;
    if (j.leaseExpiresAt && Date.parse(j.leaseExpiresAt) > nowMs) {
      return null;
    }
    const leaseToken = randomUUID();
    j.leaseOwner = owner;
    j.leaseToken = leaseToken;
    j.leaseExpiresAt = toUtcIso(leaseUntilIso);
    return leaseToken;
  }

  async releaseLease(journeyId: string, leaseToken: string): Promise<boolean> {
    const j = this.store.get(journeyId);
    if (!j || j.leaseToken !== leaseToken) return false;
    j.leaseOwner = undefined;
    j.leaseToken = undefined;
    j.leaseExpiresAt = undefined;
    return true;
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
    const j = this.store.get(journeyId);
    if (!j) return false;
    const nowMs = Date.parse(updates.nowIso);
    if (
      !j.leaseToken ||
      j.leaseToken !== updates.leaseToken ||
      !j.leaseExpiresAt ||
      Date.parse(j.leaseExpiresAt) <= nowMs
    ) {
      return false;
    }

    j.alertState = clone(updates.alertState);
    if (updates.previousRisk !== undefined) j.previousRisk = clone(updates.previousRisk);
    j.lastRisk = clone(updates.lastRisk);
    if (updates.lastCheckedAt !== undefined) j.lastCheckedAt = updates.lastCheckedAt;
    if (updates.lastProcessedTickId !== undefined) {
      j.lastProcessedTickId = updates.lastProcessedTickId;
    }
    if (updates.lastTickScheduledAt !== undefined) {
      j.lastTickScheduledAt = updates.lastTickScheduledAt;
    }
    j.nextCheckAt = updates.nextCheckAt;
    if (updates.status) j.status = updates.status;
    j.updatedAt = updates.updatedAt;
    j.leaseOwner = undefined;
    j.leaseToken = undefined;
    j.leaseExpiresAt = undefined;
    return true;
  }

  async commitTickEvaluation(
    params: CommitTickEvaluationParams
  ): Promise<CommitTickEvaluationResult> {
    const attemptNowIso = params.resolveCommitNowIso
      ? params.resolveCommitNowIso()
      : params.commitNowIso;
    const j = this.store.get(params.journeyId);
    const nowMs = Date.parse(attemptNowIso);
    if (
      !j ||
      j.status !== 'ACTIVE' ||
      !j.leaseToken ||
      j.leaseToken !== params.leaseToken ||
      !j.leaseExpiresAt ||
      Date.parse(j.leaseExpiresAt) <= nowMs
    ) {
      return {
        committed: false,
        reason: 'LEASE_LOST_OR_EXPIRED',
        notificationClaimed: false,
        notificationAlreadyExists: false,
      };
    }

    if (this.siblings?.ticks) {
      const alreadyProcessed = await this.siblings.ticks.hasProcessedTick(
        params.journeyId,
        params.tickId
      );
      if (alreadyProcessed) {
        j.leaseOwner = undefined;
        j.leaseToken = undefined;
        j.leaseExpiresAt = undefined;
        return {
          committed: false,
          reason: 'DUPLICATE_TICK',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
    }

    let notificationClaimed = false;
    let notificationAlreadyExists = false;
    if (params.notificationIntent && this.siblings?.notifications) {
      notificationClaimed = await this.siblings.notifications.claim(params.notificationIntent);
      notificationAlreadyExists = !notificationClaimed;
    }

    const intentStatus: RiskHistoryEntry['notificationIntentStatus'] = !params.notificationIntent
      ? 'NONE'
      : notificationClaimed
        ? 'PERSISTED_CLAIMED'
        : 'ALREADY_EXISTS';

    if (this.siblings?.risks) {
      await this.siblings.risks.append(
        {
          ...params.riskEntry,
          alertDecision: params.notificationIntent ? 'INTENT_TRIGGERED' : 'NONE',
          notificationIntentRequested: Boolean(params.notificationIntent),
          notificationIntentStatus: intentStatus,
          delivered: false,
          notified: false,
        },
        params.riskTtlEpochSeconds
      );
    }

    if (this.siblings?.ticks) {
      await this.siblings.ticks.markTickProcessed(
        params.journeyId,
        params.tickId,
        params.tickScheduledAtIso,
        params.tickTtlEpochSeconds
      );
    }

    j.alertState = clone(params.updates.alertState);
    if (params.updates.previousRisk !== undefined) {
      j.previousRisk = clone(params.updates.previousRisk);
    }
    j.lastRisk = clone(params.updates.lastRisk);
    j.lastCheckedAt = attemptNowIso;
    j.lastProcessedTickId = params.updates.lastProcessedTickId;
    j.lastTickScheduledAt = params.updates.lastTickScheduledAt;
    j.nextCheckAt = params.updates.nextCheckAt;
    if (params.updates.status) j.status = params.updates.status;
    j.updatedAt = attemptNowIso;
    j.leaseOwner = undefined;
    j.leaseToken = undefined;
    j.leaseExpiresAt = undefined;

    return {
      committed: true,
      notificationClaimed,
      notificationAlreadyExists,
    };
  }

  async acknowledge(
    journeyId: string,
    level: Journey['alertState']['confirmedLevel'],
    ackedAtIso: string
  ): Promise<Journey | null> {
    const j = this.store.get(journeyId);
    if (!j) return null;
    j.alertState.ackedLevel = level;
    j.alertState.ackedAt = ackedAtIso;
    j.updatedAt = ackedAtIso;
    return clone(j);
  }

  async stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null> {
    const j = this.store.get(journeyId);
    if (!j) return null;
    j.status = 'STOPPED';
    j.updatedAt = stoppedAtIso;
    return clone(j);
  }

  async bindTelegram(
    journeyId: string,
    chatId: string,
    updatedAtIso: string
  ): Promise<Journey | null> {
    const j = this.store.get(journeyId);
    if (!j) return null;
    j.telegramChatId = chatId;
    j.updatedAt = updatedAtIso;
    return clone(j);
  }
}

export class InMemorySnapshotRepo implements SnapshotRepo {
  private readonly store = new Map<string, { snapshot: TrainSnapshot; ttlEpochSeconds: number }>();

  private key(label: DataLabel, trainNumber: string, startDate: string): string {
    return `${label}#${trainNumber.trim()}#${startDate.trim()}`;
  }

  async get(
    trainNumber: string,
    startDate: string,
    label: DataLabel = 'LIVE',
    nowEpochSeconds = Math.floor(Date.now() / 1000),
    _options?: { consistentRead?: boolean }
  ): Promise<TrainSnapshot | null> {
    const entry = this.store.get(this.key(label, trainNumber, startDate));
    if (!entry) return null;
    if (entry.ttlEpochSeconds <= nowEpochSeconds) {
      // Keep physical record in map so monotonicity checks prevent older snapshots from overwriting expired newer ones.
      return null;
    }
    return clone(entry.snapshot);
  }

  async put(
    snapshot: TrainSnapshot,
    ttlEpochSeconds: number,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    if (!snapshot.sourceUpdatedAt || Number.isNaN(Date.parse(snapshot.sourceUpdatedAt))) {
      return false;
    }
    const nextUtc = toUtcIso(snapshot.sourceUpdatedAt);
    const maxAllowedFutureUtc = toUtcIso(
      new Date(
        nowEpochSeconds * 1000 + ENGINE_CONFIG.maxFutureClockSkewMinutes * 60_000
      ).toISOString()
    );

    if (snapshot.label === 'LIVE' && nextUtc > maxAllowedFutureUtc) {
      return false;
    }

    const k = this.key(snapshot.label, snapshot.trainNumber, snapshot.startDate);
    const existing = this.store.get(k);
    if (existing && existing.snapshot.sourceUpdatedAt) {
      const existingUtc = toUtcIso(existing.snapshot.sourceUpdatedAt);
      const isPoisonedFutureLive =
        snapshot.label === 'LIVE' && existingUtc > maxAllowedFutureUtc;

      if (!isPoisonedFutureLive) {
        if (nextUtc < existingUtc) {
          return false;
        }
        if (nextUtc === existingUtc) {
          if (existing.ttlEpochSeconds > nowEpochSeconds) {
            return false;
          }
          // Expired TTL cache entry with identical sourceUpdatedAt: refresh ONLY TTL,
          // preserving the stored snapshot & fetchedAt identically across both repositories.
          this.store.set(k, {
            snapshot: clone(existing.snapshot),
            ttlEpochSeconds,
          });
          return true;
        }
      }
    }
    this.store.set(k, {
      snapshot: clone(snapshot),
      ttlEpochSeconds,
    });
    return true;
  }
}

export class InMemoryRiskRepo implements RiskRepo {
  private readonly store = new Map<string, Array<{ sk: string; entry: RiskHistoryEntry; ttl: number }>>();

  async append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void> {
    const sk = `RISK#${toUtcIso(entry.tickScheduledAt ?? entry.evaluatedAt)}`;
    const list = this.store.get(entry.journeyId) ?? [];
    if (list.some((item) => item.sk === sk)) {
      return;
    }
    list.push({ sk, entry: clone(entry), ttl: ttlEpochSeconds });
    list.sort((a, b) => a.sk.localeCompare(b.sk));
    this.store.set(entry.journeyId, list);
  }

  async listByJourney(
    journeyId: string,
    limit = 50,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<RiskHistoryEntry[]> {
    const list = (this.store.get(journeyId) ?? [])
      .filter((item) => item.ttl > nowEpochSeconds)
      .map((item) => clone(item.entry));
    return list.slice(-limit);
  }
}

export class InMemoryNotificationRepo implements NotificationRepo {
  private readonly store = new Map<string, NotificationRecord>();

  private key(journeyId: string, level: string, episode: string): string {
    return `${journeyId}#${level}#${episode}`;
  }

  async claim(record: NotificationRecord): Promise<boolean> {
    const k = this.key(record.journeyId, record.level, record.episode);
    if (this.store.has(k)) return false;
    this.store.set(k, clone(record));
    return true;
  }

  async markSent(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    sentAtIso: string
  ): Promise<void> {
    const item = this.store.get(this.key(journeyId, level, episode));
    if (!item) return;
    item.status = 'SENT';
    item.sentAt = sentAtIso;
  }

  async markFailed(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    retryCount: number
  ): Promise<void> {
    const item = this.store.get(this.key(journeyId, level, episode));
    if (!item) return;
    item.status = 'FAILED';
    item.retryCount = retryCount;
  }

  async markAcked(
    journeyId: string,
    level: NotificationRecord['level'],
    episode: string,
    ackedAtIso: string
  ): Promise<void> {
    const item = this.store.get(this.key(journeyId, level, episode));
    if (!item) return;
    item.status = 'ACKED';
    item.ackedAt = ackedAtIso;
  }

  async listByJourney(journeyId: string): Promise<NotificationRecord[]> {
    const items: NotificationRecord[] = [];
    for (const rec of this.store.values()) {
      if (rec.journeyId === journeyId) items.push(clone(rec));
    }
    return items;
  }
}

interface StoredBudgetEntry {
  used: number;
  limit: number;
  reserveFloor: number;
  lastSyncedAt?: string;
  isSynced: boolean;
}

export class InMemoryBudgetRepo implements BudgetRepo {
  private readonly store = new Map<string, StoredBudgetEntry>();

  async get(
    cycleKey: string,
    limit = DEFAULT_BUDGET_LIMIT,
    reserveFloor = DEFAULT_RESERVE_FLOOR
  ): Promise<BudgetState> {
    const entry = this.store.get(cycleKey);
    if (!entry) {
      return buildBudgetState({
        cycleKey,
        used: 0,
        limit,
        reserveFloor,
        isSynced: false,
      });
    }
    return buildBudgetState({
      cycleKey,
      used: entry.used,
      limit: entry.limit,
      reserveFloor: entry.reserveFloor,
      lastSyncedAt: entry.lastSyncedAt,
      isSynced: entry.isSynced,
    });
  }

  async tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: { requireSynced?: boolean }
  ): Promise<{ allowed: boolean; state: BudgetState }> {
    const existing = this.store.get(cycleKey);
    const activeLimit = existing?.isSynced ? existing.limit : limit;
    const activeReserve = existing?.isSynced ? existing.reserveFloor : reserveFloor;
    const isSynced = existing?.isSynced ?? false;
    const effectiveLimit = Math.max(0, activeLimit - activeReserve);

    if (
      options?.requireSynced &&
      (!isSynced || activeReserve < DEFAULT_RESERVE_FLOOR)
    ) {
      return {
        allowed: false,
        state: buildBudgetState({
          cycleKey,
          used: existing?.used ?? 0,
          limit: activeLimit,
          reserveFloor: activeReserve,
          lastSyncedAt: existing?.lastSyncedAt,
          isSynced,
        }),
      };
    }

    const currentUsed = existing?.used ?? 0;

    if (effectiveLimit <= 0 || currentUsed >= effectiveLimit) {
      return {
        allowed: false,
        state: buildBudgetState({
          cycleKey,
          used: currentUsed,
          limit: activeLimit,
          reserveFloor: activeReserve,
          lastSyncedAt: existing?.lastSyncedAt,
          isSynced: existing?.isSynced ?? false,
        }),
      };
    }

    const nextUsed = currentUsed + 1;
    const nextEntry: StoredBudgetEntry = {
      used: nextUsed,
      limit: activeLimit,
      reserveFloor: activeReserve,
      lastSyncedAt: existing?.lastSyncedAt,
      isSynced: existing?.isSynced ?? false,
    };
    this.store.set(cycleKey, nextEntry);

    return {
      allowed: true,
      state: buildBudgetState({
        cycleKey,
        used: nextEntry.used,
        limit: nextEntry.limit,
        reserveFloor: nextEntry.reserveFloor,
        lastSyncedAt: nextEntry.lastSyncedAt,
        isSynced: nextEntry.isSynced,
      }),
    };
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
    const existing = this.store.get(params.cycleKey);

    if (existing?.lastSyncedAt && syncedAtUtc < toUtcIso(existing.lastSyncedAt)) {
      return {
        updated: false,
        reason: 'STALE_SYNC_TIMESTAMP',
        state: await this.get(params.cycleKey),
      };
    }

    const reconciledUsed = Math.max(existing?.used ?? 0, params.used);
    const next: StoredBudgetEntry = {
      used: reconciledUsed,
      limit: params.limit,
      reserveFloor,
      lastSyncedAt: params.syncedAtIso,
      isSynced: true,
    };
    this.store.set(params.cycleKey, next);

    return {
      updated: true,
      reason: reconciledUsed > params.used ? 'CLAMPED_TO_HIGHER_INTERNAL_USAGE' : undefined,
      state: buildBudgetState({
        cycleKey: params.cycleKey,
        used: next.used,
        limit: next.limit,
        reserveFloor: next.reserveFloor,
        lastSyncedAt: next.lastSyncedAt,
        isSynced: true,
      }),
    };
  }
}

export class InMemoryWatchdogRepo implements WatchdogRepo {
  private state: WatchdogState = {
    consecutiveErrors: 0,
    activeDueCount: 0,
  };

  async getState(): Promise<WatchdogState> {
    return clone(this.state);
  }

  async recordTickReceived(atIso: string): Promise<void> {
    this.state.lastTickReceivedAt = atIso;
  }

  async recordWorkerHeartbeat(atIso: string, activeDueCount?: number): Promise<void> {
    this.state.lastWorkerHeartbeatAt = atIso;
    if (typeof activeDueCount === 'number') {
      this.state.activeDueCount = activeDueCount;
    }
  }

  async recordTickSuccess(atIso: string, activeDueCount?: number): Promise<void> {
    this.state.lastSuccessfulProcessAt = atIso;
    this.state.lastWorkerHeartbeatAt = atIso;
    this.state.consecutiveErrors = 0;
    if (typeof activeDueCount === 'number') {
      this.state.activeDueCount = activeDueCount;
    }
  }

  async recordTickError(atIso: string, errorMessage: string): Promise<void> {
    this.state.lastWorkerHeartbeatAt = atIso;
    this.state.lastErrorAt = atIso;
    this.state.lastError = errorMessage;
    this.state.consecutiveErrors += 1;
  }
}

export class InMemoryTickDedupeRepo implements TickDedupeRepo {
  private readonly store = new Map<string, number>();

  private key(journeyId: string, tickId: string): string {
    return `${journeyId}#${tickId}`;
  }

  async hasProcessedTick(journeyId: string, tickId: string): Promise<boolean> {
    const ttl = this.store.get(this.key(journeyId, tickId));
    if (ttl === undefined) return false;
    if (ttl <= Math.floor(Date.now() / 1000)) {
      this.store.delete(this.key(journeyId, tickId));
      return false;
    }
    return true;
  }

  async markTickProcessed(
    journeyId: string,
    tickId: string,
    _scheduledAtIso: string,
    ttlEpochSeconds: number
  ): Promise<boolean> {
    const k = this.key(journeyId, tickId);
    if (await this.hasProcessedTick(journeyId, tickId)) return false;
    this.store.set(k, ttlEpochSeconds);
    return true;
  }
}

export interface RepoBundle {
  journeys: JourneyRepo;
  snapshots: SnapshotRepo;
  risks: RiskRepo;
  notifications: NotificationRepo;
  budget: BudgetRepo;
  watchdog: WatchdogRepo;
  ticks: TickDedupeRepo;
}

export function createInMemoryRepos(): RepoBundle {
  const risks = new InMemoryRiskRepo();
  const notifications = new InMemoryNotificationRepo();
  const ticks = new InMemoryTickDedupeRepo();
  const journeys = new InMemoryJourneyRepo({ risks, notifications, ticks });
  return {
    journeys,
    snapshots: new InMemorySnapshotRepo(),
    risks,
    notifications,
    budget: new InMemoryBudgetRepo(),
    watchdog: new InMemoryWatchdogRepo(),
    ticks,
  };
}
