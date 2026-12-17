import type {
  AlertState,
  BudgetRepo,
  BudgetState,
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
    return due;
  }

  async claimLease(
    journeyId: string,
    owner: string,
    nowIso: string,
    leaseUntilIso: string
  ): Promise<boolean> {
    const j = this.store.get(journeyId);
    if (!j || j.status !== 'ACTIVE') return false;
    const nowMs = Date.parse(nowIso);
    if (Date.parse(j.nextCheckAt) > nowMs) return false;
    if (j.leaseExpiresAt && Date.parse(j.leaseExpiresAt) > nowMs && j.leaseOwner !== owner) {
      return false;
    }
    j.leaseOwner = owner;
    j.leaseExpiresAt = leaseUntilIso;
    return true;
  }

  async updateAfterEvaluation(
    journeyId: string,
    updates: {
      alertState: AlertState;
      lastRisk: RiskEvaluation;
      nextCheckAt: string;
      status?: JourneyStatus;
      updatedAt: string;
    }
  ): Promise<void> {
    const j = this.store.get(journeyId);
    if (!j) return;
    j.alertState = clone(updates.alertState);
    j.lastRisk = clone(updates.lastRisk);
    j.nextCheckAt = updates.nextCheckAt;
    if (updates.status) j.status = updates.status;
    j.updatedAt = updates.updatedAt;
    j.leaseOwner = undefined;
    j.leaseExpiresAt = undefined;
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

  private key(trainNumber: string, startDate: string): string {
    return `${trainNumber.trim()}#${startDate.trim()}`;
  }

  async get(trainNumber: string, startDate: string): Promise<TrainSnapshot | null> {
    const entry = this.store.get(this.key(trainNumber, startDate));
    if (!entry) return null;
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (entry.ttlEpochSeconds <= nowEpoch) {
      this.store.delete(this.key(trainNumber, startDate));
      return null;
    }
    return clone(entry.snapshot);
  }

  async put(snapshot: TrainSnapshot, ttlEpochSeconds: number): Promise<void> {
    this.store.set(this.key(snapshot.trainNumber, snapshot.startDate), {
      snapshot: clone(snapshot),
      ttlEpochSeconds,
    });
  }
}

export class InMemoryRiskRepo implements RiskRepo {
  private readonly store = new Map<string, Array<{ entry: RiskHistoryEntry; ttl: number }>>();

  async append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void> {
    const list = this.store.get(entry.journeyId) ?? [];
    list.push({ entry: clone(entry), ttl: ttlEpochSeconds });
    this.store.set(entry.journeyId, list);
  }

  async listByJourney(journeyId: string, limit = 50): Promise<RiskHistoryEntry[]> {
    const nowEpoch = Math.floor(Date.now() / 1000);
    const list = (this.store.get(journeyId) ?? [])
      .filter((item) => item.ttl > nowEpoch)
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
  private readonly store = new Map<string, BudgetState>();

  async get(monthKey: string): Promise<BudgetState> {
    return (
      clone(this.store.get(monthKey)) ?? {
        monthKey,
        used: 0,
        limit: 500,
        reserveFloor: 50,
        remaining: 500,
      }
    );
  }

  async tryConsume(
    monthKey: string,
    limit: number,
    reserveFloor: number
  ): Promise<{ allowed: boolean; state: BudgetState }> {
    const current = await this.get(monthKey);
    const maxUsable = Math.max(0, limit - reserveFloor);
    if (current.used >= maxUsable) {
      return { allowed: false, state: current };
    }
    const next: BudgetState = {
      monthKey,
      used: current.used + 1,
      limit,
      reserveFloor,
      remaining: Math.max(0, limit - (current.used + 1)),
    };
    this.store.set(monthKey, next);
    return { allowed: true, state: clone(next) };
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
