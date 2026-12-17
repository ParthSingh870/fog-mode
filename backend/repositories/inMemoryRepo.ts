import { randomUUID } from 'node:crypto';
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
import { toUtcIso } from './timeUtils';

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryJourneyRepo implements JourneyRepo {
  private readonly store = new Map<string, Journey>();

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
    const nowMs = Date.parse(nowIso);
    const due: Journey[] = [];
    for (const j of this.store.values()) {
      if (j.status !== 'ACTIVE') continue;
      if (Date.parse(j.nextCheckAt) <= nowMs) {
        due.push(clone(j));
      }
      if (due.length >= limit) break;
    }
    due.sort((a, b) => Date.parse(a.nextCheckAt) - Date.parse(b.nextCheckAt));
    return due;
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
    j.lastRisk = clone(updates.lastRisk);
    j.nextCheckAt = updates.nextCheckAt;
    if (updates.status) j.status = updates.status;
    j.updatedAt = updates.updatedAt;
    j.leaseOwner = undefined;
    j.leaseToken = undefined;
    j.leaseExpiresAt = undefined;
    return true;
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
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<TrainSnapshot | null> {
    const entry = this.store.get(this.key(label, trainNumber, startDate));
    if (!entry) return null;
    if (entry.ttlEpochSeconds <= nowEpochSeconds) {
      this.store.delete(this.key(label, trainNumber, startDate));
      return null;
    }
    return clone(entry.snapshot);
  }

  async put(snapshot: TrainSnapshot, ttlEpochSeconds: number): Promise<boolean> {
    const k = this.key(snapshot.label, snapshot.trainNumber, snapshot.startDate);
    const existing = this.store.get(k);
    if (existing) {
      const existingUtc = toUtcIso(existing.snapshot.sourceUpdatedAt);
      const nextUtc = toUtcIso(snapshot.sourceUpdatedAt);
      if (nextUtc <= existingUtc) {
        return false;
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
  private readonly store = new Map<string, Array<{ entry: RiskHistoryEntry; ttl: number }>>();

  async append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void> {
    const list = this.store.get(entry.journeyId) ?? [];
    list.push({ entry: clone(entry), ttl: ttlEpochSeconds });
    list.sort((a, b) => Date.parse(a.entry.evaluatedAt) - Date.parse(b.entry.evaluatedAt));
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

export class InMemoryBudgetRepo implements BudgetRepo {
  private readonly store = new Map<string, number>();

  async get(cycleKey: string, limit = 500, reserveFloor = 50): Promise<BudgetState> {
    const used = this.store.get(cycleKey) ?? 0;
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
    const currentUsed = this.store.get(cycleKey) ?? 0;
    if (effectiveLimit <= 0 || currentUsed >= effectiveLimit) {
      return {
        allowed: false,
        state: {
          cycleKey,
          used: currentUsed,
          limit,
          reserveFloor,
          effectiveLimit,
          remaining: Math.max(0, effectiveLimit - currentUsed),
        },
      };
    }

    const nextUsed = currentUsed + 1;
    this.store.set(cycleKey, nextUsed);
    return {
      allowed: true,
      state: {
        cycleKey,
        used: nextUsed,
        limit,
        reserveFloor,
        effectiveLimit,
        remaining: Math.max(0, effectiveLimit - nextUsed),
      },
    };
  }
}

export interface RepoBundle {
  journeys: JourneyRepo;
  snapshots: SnapshotRepo;
  risks: RiskRepo;
  notifications: NotificationRepo;
  budget: BudgetRepo;
}

export function createInMemoryRepos(): RepoBundle {
  return {
    journeys: new InMemoryJourneyRepo(),
    snapshots: new InMemorySnapshotRepo(),
    risks: new InMemoryRiskRepo(),
    notifications: new InMemoryNotificationRepo(),
    budget: new InMemoryBudgetRepo(),
  };
}
