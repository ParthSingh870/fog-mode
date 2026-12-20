import { randomUUID } from 'node:crypto';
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
  type TelegramBindingRecord,
  type TelegramPollerFencing,
  type TelegramPollerLease,
  type TelegramRepo,
  type TelegramUpdateClaimResult,
  type TelegramUpdateStatus,
  type TickDedupeRepo,
  type TrainSnapshot,
  type WatchdogRepo,
  type WatchdogState,
} from '../../shared/types';
import { PollerLeaseLostError, toUtcIso } from './timeUtils';
import { decodeRiskCursor, encodeRiskCursor, isRejectedHistoryEntry } from './riskHistoryFilter';
import { resolveCampaignReopenCounters } from '../services/proofCampaign';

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

export class InMemoryAckRepo implements AckRepo {
  private readonly store = new Map<string, AckRecord>();

  async get(journeyId: string): Promise<AckRecord | null> {
    const rec = this.store.get(journeyId.trim());
    return rec ? clone(rec) : null;
  }

  async putAck(params: {
    journeyId: string;
    ackedLevel: RiskLevel;
    ackedEpisodeId?: string;
    ackedNotificationKey?: string;
    ackedAtIso: string;
  }): Promise<{ ack: AckRecord; updated: boolean; reason?: string }> {
    const id = params.journeyId.trim();
    const existing = this.store.get(id);
    if (!existing) {
      const created: AckRecord = {
        journeyId: id,
        ackedLevel: params.ackedLevel,
        ackedEpisodeId: params.ackedEpisodeId,
        ackedNotificationKey: params.ackedNotificationKey,
        ackedAt: params.ackedAtIso,
        ackVersion: 1,
        updatedAt: toUtcIso(params.ackedAtIso),
      };
      this.store.set(id, created);
      return { ack: clone(created), updated: true };
    }

    const existingEp = parseEpisodeOrder(existing.ackedEpisodeId);
    const incomingEp = parseEpisodeOrder(params.ackedEpisodeId);
    if (existingEp > 0 && incomingEp > 0 && incomingEp < existingEp) {
      return { ack: clone(existing), updated: false, reason: 'OLDER_EPISODE_ACK_IGNORED' };
    }

    if (
      existing.ackedEpisodeId === params.ackedEpisodeId &&
      LEVEL_RANK[params.ackedLevel] < LEVEL_RANK[existing.ackedLevel]
    ) {
      return { ack: clone(existing), updated: false, reason: 'LOWER_SEVERITY_ACK_IGNORED' };
    }

    if (
      existing.ackedEpisodeId === params.ackedEpisodeId &&
      existing.ackedLevel === params.ackedLevel
    ) {
      return { ack: clone(existing), updated: false, reason: 'IDEMPOTENT_ACK' };
    }

    const updated: AckRecord = {
      journeyId: id,
      ackedLevel: params.ackedLevel,
      ackedEpisodeId: params.ackedEpisodeId ?? existing.ackedEpisodeId,
      ackedNotificationKey: params.ackedNotificationKey ?? existing.ackedNotificationKey,
      ackedAt: params.ackedAtIso,
      ackVersion: existing.ackVersion + 1,
      updatedAt: toUtcIso(params.ackedAtIso),
    };
    this.store.set(id, updated);
    return { ack: clone(updated), updated: true };
  }
}

export class InMemoryJourneyRepo implements JourneyRepo {
  private readonly store = new Map<string, Journey>();

  constructor(
    private readonly siblings?: {
      risks?: RiskRepo;
      notifications?: NotificationRepo;
      ticks?: TickDedupeRepo;
      ack?: AckRepo;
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
    if (updates.status) {
      j.status = updates.status;
      if (updates.status !== 'ACTIVE' && !j.closedAt) {
        j.closedAt = updates.updatedAt;
      }
    }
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

    if (this.siblings?.ack && params.expectedAckVersion !== undefined) {
      const currentAck = await this.siblings.ack.get(params.journeyId);
      const actualVersion = currentAck?.ackVersion ?? 0;
      if (actualVersion !== params.expectedAckVersion) {
        return {
          committed: false,
          reason: 'ACK_VERSION_CONFLICT',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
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

    const intents =
      params.notificationIntents && params.notificationIntents.length > 0
        ? params.notificationIntents
        : params.notificationIntent
          ? [params.notificationIntent]
          : [];

    let notificationClaimed = false;
    let notificationAlreadyExists = false;
    let claimedCount = 0;
    if (intents.length > 0 && this.siblings?.notifications) {
      for (const intent of intents) {
        const claimed = await this.siblings.notifications.claim(intent);
        if (claimed) claimedCount += 1;
        else notificationAlreadyExists = true;
      }
      notificationClaimed = claimedCount > 0;
    }

    const intentStatus: RiskHistoryEntry['notificationIntentStatus'] =
      intents.length === 0
        ? 'NONE'
        : notificationClaimed
          ? 'PERSISTED_CLAIMED'
          : 'ALREADY_EXISTS';

    if (this.siblings?.risks) {
      await this.siblings.risks.append(
        {
          ...params.riskEntry,
          alertDecision: intents.length > 0 ? 'INTENT_TRIGGERED' : 'NONE',
          notificationIntentRequested: intents.length > 0,
          notificationIntentStatus: intentStatus,
          delivered: false,
          notified: false,
        },
        params.riskTtlEpochSeconds
      );
    }

    if (this.siblings?.ack && params.expectedAckVersion !== undefined) {
      const currentAck = await this.siblings.ack.get(params.journeyId);
      const actualVersion = currentAck?.ackVersion ?? 0;
      if (actualVersion !== params.expectedAckVersion) {
        return {
          committed: false,
          reason: 'ACK_VERSION_CONFLICT',
          notificationClaimed: false,
          notificationAlreadyExists: false,
        };
      }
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
    if (params.updates.status) {
      j.status = params.updates.status;
      if (params.updates.status !== 'ACTIVE' && !j.closedAt) {
        j.closedAt = attemptNowIso;
      }
    }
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
    if (j.status === 'ACTIVE') {
      j.updatedAt = ackedAtIso;
    } else {
      j.closedAt = j.closedAt ?? j.lastCheckedAt ?? j.updatedAt;
    }
    return clone(j);
  }

  async stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null> {
    const j = this.store.get(journeyId);
    if (!j) return null;
    if (j.status === 'ACTIVE') {
      j.status = 'STOPPED_BY_USER';
      j.closedAt = j.closedAt ?? stoppedAtIso;
      j.updatedAt = stoppedAtIso;
    }
    return clone(j);
  }

  async bindTelegram(
    journeyId: string,
    chatId: string,
    updatedAtIso: string
  ): Promise<Journey | null> {
    const j = this.store.get(journeyId);
    if (!j || j.status !== 'ACTIVE') return null;
    if (j.telegramChatId && j.telegramChatId !== chatId) {
      return null;
    }
    j.telegramChatId = chatId;
    j.updatedAt = updatedAtIso;
    return clone(j);
  }

  /** Internal helper for transactional binding parity in InMemoryTelegramRepo. */
  bindTelegramIfUnboundOrSame(
    journeyId: string,
    chatId: string,
    updatedAtIso: string
  ): { ok: true; journey: Journey; alreadySame: boolean } | { ok: false; reason: 'JOURNEY_NOT_FOUND' | 'JOURNEY_NOT_ACTIVE' | 'JOURNEY_ALREADY_BOUND' } {
    const j = this.store.get(journeyId);
    if (!j) return { ok: false, reason: 'JOURNEY_NOT_FOUND' };
    if (j.status !== 'ACTIVE') return { ok: false, reason: 'JOURNEY_NOT_ACTIVE' };
    if (j.telegramChatId && j.telegramChatId !== chatId) {
      return { ok: false, reason: 'JOURNEY_ALREADY_BOUND' };
    }
    const alreadySame = j.telegramChatId === chatId;
    j.telegramChatId = chatId;
    j.updatedAt = updatedAtIso;
    return { ok: true, journey: clone(j), alreadySame };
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
    const maxRawItems = maxRawPages * pageSize;
    const cursorSk = decodeRiskCursor(options.cursor);

    const all = this.store.get(journeyId) ?? [];
    const collected: RiskHistoryEntry[] = [];
    let scannedCount = 0;
    let hasMore = false;
    let nextCursor: string | undefined;

    for (let idx = all.length - 1; idx >= 0; idx -= 1) {
      const item = all[idx]!;
      if (cursorSk && item.sk >= cursorSk) {
        continue;
      }
      scannedCount += 1;
      if (item.ttl > nowEpochSeconds && !isRejectedHistoryEntry(item.entry)) {
        collected.push(clone(item.entry));
        if (collected.length >= limit) {
          hasMore = idx > 0;
          if (hasMore) {
            nextCursor = encodeRiskCursor(item.sk);
          }
          break;
        }
      }
      if (scannedCount >= maxRawItems) {
        hasMore = idx > 0;
        if (hasMore) {
          nextCursor = encodeRiskCursor(item.sk);
        }
        break;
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

export class InMemoryNotificationRepo implements NotificationRepo {
  private readonly store = new Map<string, NotificationRecord>();
  private readonly dashboardStore = new Map<string, DashboardNotificationRecord>();

  private outboxKey(record: Pick<NotificationRecord, 'level' | 'episode' | 'notificationKey'>): string {
    return record.notificationKey ?? `${record.level}#${record.episode}`;
  }

  private mapKey(journeyId: string, outboxKey: string): string {
    return `${journeyId}#${outboxKey}`;
  }

  async claim(record: NotificationRecord): Promise<boolean> {
    const k = this.mapKey(record.journeyId, this.outboxKey(record));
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
    const item = this.store.get(this.mapKey(journeyId, `${level}#${episode}`));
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
    const item = this.store.get(this.mapKey(journeyId, `${level}#${episode}`));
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
    const item = this.store.get(this.mapKey(journeyId, `${level}#${episode}`));
    if (!item) return;
    item.status = 'ACKED';
    item.ackedAt = ackedAtIso;
  }

  async listByJourney(journeyId: string): Promise<NotificationRecord[]> {
    const items: NotificationRecord[] = [];
    for (const rec of this.store.values()) {
      if (rec.journeyId === journeyId) items.push(clone(rec));
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listPageByJourney(
    journeyId: string,
    limit = 20,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }> {
    const all = await this.listByJourney(journeyId);
    const start = cursor ? Number(cursor) : 0;
    const items = all.slice(start, start + limit);
    const nextIdx = start + items.length;
    return {
      items,
      nextCursor: nextIdx < all.length ? String(nextIdx) : undefined,
    };
  }

  private sortKey(rec: NotificationRecord): string {
    const nextUtc = toUtcIso(rec.nextAttemptAt ?? rec.createdAt);
    const createdUtc = toUtcIso(rec.createdAt);
    return `${nextUtc}#${createdUtc}#${this.outboxKey(rec)}`;
  }

  async listPendingOutboxPage(
    nowUtcIso: string,
    limit = 25,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }> {
    const upperBound = `${toUtcIso(nowUtcIso)}~`;
    const eligible = Array.from(this.store.values())
      .filter(
        (rec) =>
          rec.schemaVersion === 2 &&
          (rec.status === 'PENDING' || rec.status === 'CLAIMED' || rec.status === 'FAILED') &&
          this.sortKey(rec) <= upperBound
      )
      .sort((a, b) => this.sortKey(a).localeCompare(this.sortKey(b)))
      .map((rec) => clone(rec));

    const start = cursor ? Number(cursor) : 0;
    const items = eligible.slice(start, start + limit);
    const nextIdx = start + items.length;
    return {
      items,
      nextCursor: nextIdx < eligible.length ? String(nextIdx) : undefined,
    };
  }

  async claimOutboxForDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
  }): Promise<boolean> {
    const rec = this.store.get(this.mapKey(params.journeyId, params.outboxKey));
    if (!rec || rec.schemaVersion !== 2) return false;

    const nowUtc = toUtcIso(params.nowUtcIso);
    const nextUtc = toUtcIso(rec.nextAttemptAt ?? rec.createdAt);
    const expUtc = rec.claimExpiresAt ? toUtcIso(rec.claimExpiresAt) : '';

    const canClaim =
      (rec.status === 'PENDING' && nextUtc <= nowUtc) ||
      (rec.status === 'FAILED' && nextUtc <= nowUtc) ||
      (rec.status === 'CLAIMED' && Boolean(expUtc) && expUtc <= nowUtc);

    if (!canClaim) return false;

    rec.status = 'CLAIMED';
    rec.claimToken = params.claimToken;
    rec.claimExpiresAt = toUtcIso(params.claimExpiresAtUtc);
    rec.nextAttemptAt = toUtcIso(params.claimExpiresAtUtc);
    return true;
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
    const rec = this.store.get(this.mapKey(params.journeyId, params.outboxKey));
    if (!rec || rec.status !== 'CLAIMED' || rec.claimToken !== params.claimToken) {
      return false;
    }
    const nowUtc = toUtcIso(params.nowUtcIso);
    if (!rec.claimExpiresAt || toUtcIso(rec.claimExpiresAt) <= nowUtc) {
      return false;
    }

    rec.status = params.outcome;
    rec.claimToken = undefined;
    rec.claimExpiresAt = undefined;
    rec.nextAttemptAt = undefined;
    if (params.outcome === 'SENT') {
      rec.sentAt = nowUtc;
      rec.deliveredAt = nowUtc;
      if (params.telegramMessageId !== undefined) {
        rec.telegramMessageId = params.telegramMessageId;
      }
    } else {
      rec.suppressedAt = nowUtc;
      rec.suppressedReason = params.suppressedReason;
    }
    return true;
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
    const rec = this.store.get(this.mapKey(params.journeyId, params.outboxKey));
    if (!rec || rec.status !== 'CLAIMED' || rec.claimToken !== params.claimToken) {
      return 'CLAIM_LOST';
    }
    const nowUtc = toUtcIso(params.nowUtcIso);
    if (!rec.claimExpiresAt || toUtcIso(rec.claimExpiresAt) <= nowUtc) {
      return 'CLAIM_LOST';
    }

    rec.claimToken = undefined;
    rec.claimExpiresAt = undefined;
    rec.retryCount = params.retryCount;
    rec.lastError = params.errorMessage;
    if (params.retryCount >= params.maxAttempts) {
      rec.status = 'PERMANENT_FAILED';
      rec.nextAttemptAt = undefined;
      return 'PERMANENT_FAILED';
    }
    rec.status = 'FAILED';
    rec.nextAttemptAt = toUtcIso(params.nextAttemptAtUtc);
    return 'FAILED';
  }

  async saveDashboardNotification(record: DashboardNotificationRecord): Promise<boolean> {
    const k = `${record.journeyId}#${record.notificationKey}`;
    if (this.dashboardStore.has(k)) return false;
    this.dashboardStore.set(k, clone(record));
    return true;
  }

  async listDashboardNotifications(
    journeyId: string,
    limit = 20,
    cursor?: string
  ): Promise<{ items: DashboardNotificationRecord[]; nextCursor?: string }> {
    const all = Array.from(this.dashboardStore.values())
      .filter((d) => d.journeyId === journeyId)
      .sort((a, b) => a.availableAt.localeCompare(b.availableAt))
      .map((d) => clone(d));
    const start = cursor ? Number(cursor) : 0;
    const items = all.slice(start, start + limit);
    const nextIdx = start + items.length;
    return {
      items,
      nextCursor: nextIdx < all.length ? String(nextIdx) : undefined,
    };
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
  private readonly campaignStatusReaders: Array<(campaignKey: string) => string | null> = [];

  registerProofCampaignStatusReader(reader: (campaignKey: string) => string | null): void {
    this.campaignStatusReaders.push(reader);
  }

  private hasOpenProofCampaignSync(campaignKey = 'B4'): boolean {
    const normalized = campaignKey.trim().toUpperCase() || 'B4';
    for (const reader of this.campaignStatusReaders) {
      const status = reader(normalized);
      if (status !== null && status !== 'CLOSED') {
        return true;
      }
    }
    return false;
  }

  async isProofCampaignOpen(campaignKey = 'B4'): Promise<boolean> {
    return this.hasOpenProofCampaignSync(campaignKey);
  }

  getSync(
    cycleKey: string,
    limit = DEFAULT_BUDGET_LIMIT,
    reserveFloor = DEFAULT_RESERVE_FLOOR
  ): BudgetState {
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

  async get(
    cycleKey: string,
    limit = DEFAULT_BUDGET_LIMIT,
    reserveFloor = DEFAULT_RESERVE_FLOOR
  ): Promise<BudgetState> {
    return this.getSync(cycleKey, limit, reserveFloor);
  }

  tryConsumeSync(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): { allowed: boolean; reason?: string; state: BudgetState } {
    if (
      options?.rejectIfProofCampaignOpen &&
      this.hasOpenProofCampaignSync(options.campaignKey)
    ) {
      return {
        allowed: false,
        reason: 'PROOF_CAMPAIGN_ACTIVE',
        state: this.getSync(cycleKey, limit, reserveFloor),
      };
    }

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
        reason: !isSynced ? 'BUDGET_UNSYNCED' : 'BUDGET_RESERVE_VIOLATED',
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
        reason: 'BUDGET_PROTECTED',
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
    return this.tryConsumeSync(cycleKey, limit, reserveFloor, options);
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

interface InMemoryUpdateState {
  updateId: number;
  status: TelegramUpdateStatus;
  claimToken?: string;
  claimExpiresAt?: string;
  attempts: number;
  maxAttempts: number;
  attemptsIncrementedOnClaim?: boolean;
  pendingConfirmationCount?: number;
  pendingSinceUtc?: string;
  nextAttemptAt?: string;
  ttl: number;
  lastError?: string;
  updatedAt: string;
}

export class InMemoryTelegramRepo implements TelegramRepo {
  private readonly bindings = new Map<
    string,
    TelegramBindingRecord & { ttl: number; consumedByChatId?: string }
  >();
  private readonly chatJourneys = new Map<string, Set<string>>();
  private pollOffset = 0;
  private pollerLease: TelegramPollerLease | null = null;
  private readonly updates = new Map<number, InMemoryUpdateState>();

  constructor(private readonly journeys?: InMemoryJourneyRepo) {}

  private assertPollerFencing(fencing?: TelegramPollerFencing): void {
    if (!fencing) return;
    const fenceNow = toUtcIso(fencing.nowUtcIso);
    if (
      !this.pollerLease ||
      this.pollerLease.ownerId !== fencing.ownerId ||
      this.pollerLease.claimToken !== fencing.claimToken ||
      this.pollerLease.leaseExpiresAt <= fenceNow
    ) {
      throw new PollerLeaseLostError(
        `Telegram poller lease rejected for owner=${fencing.ownerId}`
      );
    }
  }

  async createBindingCode(params: {
    codeHash: string;
    journeyId: string;
    createdAtIso: string;
    expiresAtIso: string;
    ttlEpochSeconds: number;
  }): Promise<void> {
    this.bindings.set(params.codeHash, {
      codeHash: params.codeHash,
      journeyId: params.journeyId,
      status: 'ACTIVE',
      createdAt: toUtcIso(params.createdAtIso),
      expiresAt: toUtcIso(params.expiresAtIso),
      ttl: params.ttlEpochSeconds,
    });
  }

  async bindChatWithCode(params: {
    codeHash: string;
    chatId: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult> {
    const rec = this.bindings.get(params.codeHash);
    if (!rec) return { status: 'INVALID' };
    const nowUtc = toUtcIso(params.nowUtcIso);

    if (rec.status === 'CONSUMED') {
      if (rec.consumedByChatId === params.chatId && this.journeys) {
        const j = await this.journeys.getById(rec.journeyId);
        if (j && j.telegramChatId === params.chatId) {
          await this.linkChatJourney(params.chatId, rec.journeyId, nowUtc);
          return {
            status: 'BOUND',
            journeyId: rec.journeyId,
            journey: j,
            alreadyBoundToSameChat: true,
          };
        }
      }
      return { status: 'ALREADY_USED' };
    }
    if (rec.status === 'REVOKED') return { status: 'REVOKED' };
    if (rec.expiresAt <= nowUtc) return { status: 'EXPIRED' };

    if (!this.journeys) {
      throw new Error('InMemoryTelegramRepo requires InMemoryJourneyRepo for bindChatWithCode');
    }

    // Validate all preconditions atomically before mutating binding, journey, or reverse index
    const bindRes = this.journeys.bindTelegramIfUnboundOrSame(rec.journeyId, params.chatId, nowUtc);
    if (!bindRes.ok) {
      return { status: bindRes.reason };
    }

    rec.status = 'CONSUMED';
    rec.consumedAt = nowUtc;
    rec.consumedByChatId = params.chatId;
    await this.linkChatJourney(params.chatId, rec.journeyId, nowUtc);

    return {
      status: 'BOUND',
      journeyId: rec.journeyId,
      journey: bindRes.journey,
      alreadyBoundToSameChat: bindRes.alreadySame,
    };
  }

  async consumeBindingCode(params: {
    codeHash: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult> {
    const rec = this.bindings.get(params.codeHash);
    if (!rec) return { status: 'INVALID' };
    if (rec.status === 'CONSUMED') return { status: 'ALREADY_USED' };
    if (rec.status === 'REVOKED') return { status: 'REVOKED' };
    const nowUtc = toUtcIso(params.nowUtcIso);
    if (rec.expiresAt <= nowUtc) return { status: 'EXPIRED' };
    rec.status = 'CONSUMED';
    rec.consumedAt = nowUtc;
    return { status: 'BOUND', journeyId: rec.journeyId };
  }

  async invalidateBindingCode(codeHash: string, revokedAtIso: string): Promise<boolean> {
    const rec = this.bindings.get(codeHash);
    if (!rec || rec.status !== 'ACTIVE') return false;
    rec.status = 'REVOKED';
    rec.revokedAt = toUtcIso(revokedAtIso);
    return true;
  }

  async linkChatJourney(chatId: string, journeyId: string, _linkedAtIso: string): Promise<void> {
    let set = this.chatJourneys.get(chatId);
    if (!set) {
      set = new Set<string>();
      this.chatJourneys.set(chatId, set);
    }
    set.add(journeyId);
  }

  async listJourneyIdsForChat(chatId: string): Promise<string[]> {
    const set = this.chatJourneys.get(chatId);
    return set ? Array.from(set.values()) : [];
  }

  async getPollOffset(): Promise<number> {
    return this.pollOffset;
  }

  async setPollOffset(
    nextOffset: number,
    _updatedAtIso: string,
    fencing?: TelegramPollerFencing
  ): Promise<void> {
    this.assertPollerFencing(fencing);
    if (nextOffset > this.pollOffset) {
      this.pollOffset = nextOffset;
    }
  }

  async claimUpdateDedupe(updateId: number, ttlEpochSeconds: number): Promise<boolean> {
    const existing = this.updates.get(updateId);
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (existing && existing.ttl > nowEpoch) {
      return false;
    }
    this.updates.set(updateId, {
      updateId,
      status: 'DONE',
      attempts: 1,
      maxAttempts: 1,
      ttl: ttlEpochSeconds,
      updatedAt: new Date().toISOString(),
    });
    return true;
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
    const existing = this.updates.get(params.updateId);

    if (!existing) {
      this.updates.set(params.updateId, {
        updateId: params.updateId,
        status: 'PROCESSING',
        claimToken: params.claimToken,
        claimExpiresAt: expUtc,
        attempts: 1,
        maxAttempts,
        attemptsIncrementedOnClaim: true,
        pendingConfirmationCount: 0,
        ttl: params.ttlEpochSeconds,
        updatedAt: nowUtc,
      });
      return {
        status: 'CLAIMED',
        attempts: 1,
        maxAttempts,
      };
    }

    if (existing.status === 'DONE') {
      return { status: 'ALREADY_DONE' };
    }
    if (existing.status === 'FAILED_TERMINAL') {
      return { status: 'ALREADY_TERMINAL' };
    }
    if (existing.status === 'PENDING_CONFIRMATION') {
      if (existing.nextAttemptAt && existing.nextAttemptAt > nowUtc) {
        return { status: 'CONTENDED' };
      }
      const nextPendingCount = (existing.pendingConfirmationCount ?? 0) + 1;
      existing.status = 'PROCESSING';
      existing.claimToken = params.claimToken;
      existing.claimExpiresAt = expUtc;
      existing.maxAttempts = maxAttempts;
      existing.attemptsIncrementedOnClaim = false;
      existing.pendingConfirmationCount = nextPendingCount;
      existing.nextAttemptAt = undefined;
      existing.ttl = params.ttlEpochSeconds;
      existing.updatedAt = nowUtc;
      return {
        status: 'CLAIMED',
        attempts: existing.attempts,
        maxAttempts,
        pendingConfirmationCount: nextPendingCount,
        pendingSinceUtc: existing.pendingSinceUtc,
        resumedFromPendingConfirmation: true,
      };
    }
    if (existing.status === 'PROCESSING' && existing.claimExpiresAt && existing.claimExpiresAt > nowUtc) {
      return { status: 'CONTENDED' };
    }

    if (existing.attempts >= maxAttempts) {
      existing.status = 'FAILED_TERMINAL';
      existing.claimToken = undefined;
      existing.claimExpiresAt = undefined;
      existing.attemptsIncrementedOnClaim = false;
      existing.updatedAt = nowUtc;
      return { status: 'ALREADY_TERMINAL' };
    }

    const nextAttempts = existing.attempts + 1;
    existing.status = 'PROCESSING';
    existing.claimToken = params.claimToken;
    existing.claimExpiresAt = expUtc;
    existing.attempts = nextAttempts;
    existing.maxAttempts = maxAttempts;
    existing.attemptsIncrementedOnClaim = true;
    existing.ttl = params.ttlEpochSeconds;
    existing.updatedAt = nowUtc;
    return {
      status: 'CLAIMED',
      attempts: nextAttempts,
      maxAttempts,
      ...((existing.pendingConfirmationCount ?? 0) > 0
        ? { pendingConfirmationCount: existing.pendingConfirmationCount }
        : {}),
      ...(existing.pendingSinceUtc ? { pendingSinceUtc: existing.pendingSinceUtc } : {}),
    };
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
    this.assertPollerFencing(params.fencing);
    const existing = this.updates.get(params.updateId);
    if (
      !existing ||
      existing.status !== 'PROCESSING' ||
      existing.claimToken !== params.claimToken
    ) {
      return false;
    }
    const nowUtc = toUtcIso(params.nowUtcIso);

    if (params.outcome === 'PENDING_CONFIRMATION') {
      if (existing.attemptsIncrementedOnClaim) {
        existing.attempts = Math.max(0, existing.attempts - 1);
      }
      existing.status = 'PENDING_CONFIRMATION';
      existing.pendingSinceUtc =
        existing.pendingSinceUtc ??
        (params.pendingSinceUtc ? toUtcIso(params.pendingSinceUtc) : nowUtc);
      existing.nextAttemptAt = params.nextAttemptAtUtc
        ? toUtcIso(params.nextAttemptAtUtc)
        : nowUtc;
      existing.claimToken = undefined;
      existing.claimExpiresAt = undefined;
      existing.attemptsIncrementedOnClaim = false;
      existing.updatedAt = nowUtc;
      if (params.ttlEpochSeconds !== undefined) existing.ttl = params.ttlEpochSeconds;
      if (params.errorMessage !== undefined) existing.lastError = params.errorMessage;
      return true;
    }

    if (params.outcome === 'FAILED_RETRYABLE' && !existing.attemptsIncrementedOnClaim) {
      existing.attempts += 1;
    }

    const effectiveOutcome =
      params.outcome === 'FAILED_RETRYABLE' && existing.attempts >= existing.maxAttempts
        ? 'FAILED_TERMINAL'
        : params.outcome;

    existing.status = effectiveOutcome;
    existing.claimToken = undefined;
    existing.claimExpiresAt = undefined;
    existing.attemptsIncrementedOnClaim = false;
    existing.nextAttemptAt = undefined;
    existing.updatedAt = nowUtc;
    if (params.ttlEpochSeconds !== undefined) {
      existing.ttl = params.ttlEpochSeconds;
    }
    if (params.errorMessage !== undefined) {
      existing.lastError = params.errorMessage;
    }
    return true;
  }

  async getPollerLease(): Promise<TelegramPollerLease | null> {
    return this.pollerLease ? clone(this.pollerLease) : null;
  }

  async claimPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.leaseExpiresAtUtc);
    const cur = this.pollerLease;
    if (
      cur &&
      cur.leaseExpiresAt > nowUtc &&
      !(cur.ownerId === params.ownerId && cur.claimToken === params.claimToken)
    ) {
      return false;
    }
    this.pollerLease = {
      ownerId: params.ownerId,
      claimToken: params.claimToken,
      acquiredAt:
        cur && cur.ownerId === params.ownerId && cur.claimToken === params.claimToken
          ? cur.acquiredAt
          : nowUtc,
      leaseExpiresAt: expUtc,
      updatedAt: nowUtc,
    };
    return true;
  }

  async renewPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean> {
    const nowUtc = toUtcIso(params.nowUtcIso);
    const expUtc = toUtcIso(params.leaseExpiresAtUtc);
    const cur = this.pollerLease;
    if (
      !cur ||
      cur.ownerId !== params.ownerId ||
      cur.claimToken !== params.claimToken ||
      cur.leaseExpiresAt <= nowUtc
    ) {
      return false;
    }
    cur.leaseExpiresAt = expUtc;
    cur.updatedAt = nowUtc;
    return true;
  }

  async releasePollerLease(params: {
    ownerId: string;
    claimToken: string;
  }): Promise<boolean> {
    if (
      !this.pollerLease ||
      this.pollerLease.ownerId !== params.ownerId ||
      this.pollerLease.claimToken !== params.claimToken
    ) {
      return false;
    }
    this.pollerLease = null;
    return true;
  }
}

export class InMemoryAlternativesCacheRepo implements AlternativesCacheRepo {
  private readonly entries = new Map<string, AlternativesCacheEntry>();
  private readonly claims = new Map<
    string,
    {
      claimToken?: string;
      claimExpiresAtUtc?: string;
      nextAllowedRefreshAtUtc?: string;
      ttlEpochSeconds: number;
    }
  >();

  async get(
    cacheKey: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<AlternativesCacheEntry | null> {
    const item = this.entries.get(cacheKey);
    if (!item) return null;
    if (item.expiresAtEpochSeconds <= nowEpochSeconds || item.ttlEpochSeconds <= nowEpochSeconds) {
      return null;
    }
    return clone(item);
  }

  async put(
    entry: AlternativesCacheEntry,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    const sizeBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (sizeBytes > 350_000) {
      throw new Error(`Alternatives cache entry exceeds safe item size limit (${sizeBytes} bytes).`);
    }
    const existing = this.entries.get(entry.cacheKey);
    const newFetchedUtc = toUtcIso(entry.fetchedAt);
    if (existing) {
      const existingExpired =
        existing.expiresAtEpochSeconds <= nowEpochSeconds ||
        existing.ttlEpochSeconds <= nowEpochSeconds;
      const existingFetchedUtc = toUtcIso(existing.fetchedAt);
      if (!existingExpired && newFetchedUtc <= existingFetchedUtc) {
        return false;
      }
    }
    this.entries.set(entry.cacheKey, clone(entry));
    return true;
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
    const cur = this.claims.get(params.claimKey);
    if (cur) {
      if (cur.nextAllowedRefreshAtUtc && cur.nextAllowedRefreshAtUtc > nowUtc) {
        return {
          acquired: false,
          reason: 'COOLDOWN_ACTIVE',
          nextAllowedRefreshAt: cur.nextAllowedRefreshAtUtc,
        };
      }
      if (cur.claimExpiresAtUtc && cur.claimExpiresAtUtc > nowUtc) {
        return {
          acquired: false,
          reason: 'IN_FLIGHT_CONFLICT',
        };
      }
    }

    const nowEpoch = Math.floor(Date.parse(nowUtc) / 1000);
    this.claims.set(params.claimKey, {
      claimToken: params.claimToken,
      claimExpiresAtUtc: claimExpUtc,
      nextAllowedRefreshAtUtc: cur?.nextAllowedRefreshAtUtc,
      ttlEpochSeconds: nowEpoch + Math.max(3600, params.minCooldownSeconds + 300),
    });
    return { acquired: true, reason: 'ACQUIRED' };
  }

  async completeRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
    nowUtcIso: string;
    nextAllowedRefreshAtUtc: string;
    ttlEpochSeconds: number;
  }): Promise<boolean> {
    const cur = this.claims.get(params.claimKey);
    if (!cur || cur.claimToken !== params.claimToken) return false;
    cur.claimToken = undefined;
    cur.claimExpiresAtUtc = undefined;
    cur.nextAllowedRefreshAtUtc = toUtcIso(params.nextAllowedRefreshAtUtc);
    cur.ttlEpochSeconds = params.ttlEpochSeconds;
    return true;
  }

  async releaseRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
  }): Promise<boolean> {
    const cur = this.claims.get(params.claimKey);
    if (!cur || cur.claimToken !== params.claimToken) return false;
    cur.claimToken = undefined;
    cur.claimExpiresAtUtc = undefined;
    return true;
  }
}

export class InMemoryProofCampaignRepo implements ProofCampaignRepo {
  private readonly store = new Map<string, ProofCampaignRecord>();

  constructor(private readonly budgetRepo: InMemoryBudgetRepo) {
    this.budgetRepo.registerProofCampaignStatusReader((campaignKey) => {
      const rec = this.store.get(this.normalizeKey(campaignKey));
      return rec ? rec.status : null;
    });
  }

  private normalizeKey(campaignKey = 'B4'): string {
    return campaignKey.trim().toUpperCase() || 'B4';
  }

  async get(campaignKey = 'B4'): Promise<ProofCampaignRecord | null> {
    const rec = this.store.get(this.normalizeKey(campaignKey));
    return rec ? clone(rec) : null;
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
    const key = this.normalizeKey(params.campaignKey);
    const runId = params.runId.trim();
    if (!runId) {
      throw new Error('Campaign runId must be a non-empty string.');
    }
    if (!Number.isInteger(params.cap) || params.cap < 1 || params.cap > B4_PROOF_MAX_CAP) {
      throw new Error(`Campaign cap must be an integer between 1 and ${B4_PROOF_MAX_CAP}.`);
    }

    const awaitedBudget = await this.budgetRepo.get(
      params.cycleKey,
      params.budgetLimit,
      params.reserveFloor
    );
    // Re-read synchronously after any await so concurrent begin/tryConsume cannot interleave.
    const budgetState =
      this.budgetRepo.get === InMemoryBudgetRepo.prototype.get
        ? this.budgetRepo.getSync(params.cycleKey, params.budgetLimit, params.reserveFloor)
        : awaitedBudget;
    const existingRaw = this.store.get(key) ?? null;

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
    this.store.set(key, clone(campaign));
    return { campaign: clone(campaign), budgetState };
  }

  async end(params: {
    campaignKey?: string;
    runId?: string;
    nowUtcIso: string;
    endReason?: string;
  }): Promise<ProofCampaignRecord | null> {
    const key = this.normalizeKey(params.campaignKey);
    const existing = this.store.get(key);
    if (!existing) return null;
    if (params.runId && existing.runId !== params.runId.trim()) {
      throw new Error(
        `Campaign runId mismatch on end: expected "${existing.runId}", got "${params.runId}".`
      );
    }
    if (existing.status === 'CLOSED') {
      return clone(existing);
    }
    const nowUtc = toUtcIso(params.nowUtcIso);
    existing.status = 'CLOSED';
    existing.endedAtUtc = nowUtc;
    existing.updatedAtUtc = nowUtc;
    existing.endReason = params.endReason?.trim() || 'COMPLETED';
    return clone(existing);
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
    const key = this.normalizeKey(params.campaignKey);
    const effectiveReserve = Math.max(DEFAULT_RESERVE_FLOOR, params.reserveFloor);
    const awaitedBudget = await this.budgetRepo.get(
      params.cycleKey,
      params.limit,
      effectiveReserve
    );

    const evaluatePreconditions = (
      budgetState: BudgetState,
      campaign: ProofCampaignRecord | undefined
    ): string | null => {
      if (!campaign) return 'PROOF_CAMPAIGN_MISSING';
      if (campaign.status !== 'OPEN') return 'PROOF_CAMPAIGN_CLOSED';
      if (params.expectedRunId && campaign.runId !== params.expectedRunId.trim()) {
        return 'PROOF_CAMPAIGN_RUN_ID_MISMATCH';
      }
      if (campaign.cycleKey !== params.cycleKey) return 'PROOF_CAMPAIGN_CYCLE_MISMATCH';
      if (!budgetState.isSynced) return 'BUDGET_UNSYNCED';
      if (
        budgetState.reserveFloor < DEFAULT_RESERVE_FLOOR ||
        params.reserveFloor < DEFAULT_RESERVE_FLOOR
      ) {
        return 'BUDGET_RESERVE_VIOLATED';
      }
      if (budgetState.used < campaign.baselineMonthlyUsed) return 'BUDGET_BASELINE_RESET';
      if (budgetState.usableRemaining <= 0) return 'MONTHLY_BUDGET_EXHAUSTED';
      if (!Number.isInteger(campaign.cap) || campaign.cap < 1 || campaign.cap > B4_PROOF_MAX_CAP) {
        return 'PROOF_CAMPAIGN_INVALID_CAP';
      }
      if (campaign.usedAttempts >= campaign.cap || campaign.usedAttempts >= B4_PROOF_MAX_CAP) {
        return 'PROOF_CAMPAIGN_CAP_REACHED';
      }
      return null;
    };

    const budgetState =
      this.budgetRepo.get === InMemoryBudgetRepo.prototype.get
        ? this.budgetRepo.getSync(params.cycleKey, params.limit, effectiveReserve)
        : awaitedBudget;
    const campaign = this.store.get(key);
    const rejection = evaluatePreconditions(budgetState, campaign);
    if (rejection || !campaign) {
      return {
        allowed: false,
        reason: rejection ?? 'PROOF_CAMPAIGN_MISSING',
        budgetState,
        campaign: campaign ? clone(campaign) : null,
      };
    }

    if (this.budgetRepo.tryConsume === InMemoryBudgetRepo.prototype.tryConsume) {
      const consumed = this.budgetRepo.tryConsumeSync(
        params.cycleKey,
        params.limit,
        effectiveReserve,
        { requireSynced: true }
      );
      if (!consumed.allowed) {
        return {
          allowed: false,
          reason: 'MONTHLY_BUDGET_EXHAUSTED',
          budgetState: consumed.state,
          campaign: clone(campaign),
        };
      }
      campaign.usedAttempts += 1;
      campaign.byPath[params.category] = (campaign.byPath[params.category] ?? 0) + 1;
      campaign.lastCategory = params.category;
      campaign.updatedAtUtc = toUtcIso(params.nowUtcIso);
      return {
        allowed: true,
        budgetState: consumed.state,
        campaign: clone(campaign),
      };
    }

    const lockedRunId = campaign.runId;
    const consumed = await this.budgetRepo.tryConsume(
      params.cycleKey,
      params.limit,
      effectiveReserve,
      { requireSynced: true }
    );
    if (!consumed.allowed) {
      return {
        allowed: false,
        reason: 'MONTHLY_BUDGET_EXHAUSTED',
        budgetState: consumed.state,
        campaign: clone(campaign),
      };
    }
    const latestCampaign = this.store.get(key);
    if (
      !latestCampaign ||
      latestCampaign.status !== 'OPEN' ||
      latestCampaign.runId !== lockedRunId ||
      latestCampaign.usedAttempts >= latestCampaign.cap
    ) {
      return {
        allowed: false,
        reason: !latestCampaign
          ? 'PROOF_CAMPAIGN_MISSING'
          : latestCampaign.status !== 'OPEN'
            ? 'PROOF_CAMPAIGN_CLOSED'
            : latestCampaign.runId !== lockedRunId
              ? 'PROOF_CAMPAIGN_RUN_ID_MISMATCH'
              : 'PROOF_CAMPAIGN_CAP_REACHED',
        budgetState: consumed.state,
        campaign: latestCampaign ? clone(latestCampaign) : null,
      };
    }

    latestCampaign.usedAttempts += 1;
    latestCampaign.byPath[params.category] = (latestCampaign.byPath[params.category] ?? 0) + 1;
    latestCampaign.lastCategory = params.category;
    latestCampaign.updatedAtUtc = toUtcIso(params.nowUtcIso);

    return {
      allowed: true,
      budgetState: consumed.state,
      campaign: clone(latestCampaign),
    };
  }
}

export interface RepoBundle {
  journeys: JourneyRepo;
  snapshots: SnapshotRepo;
  risks: RiskRepo;
  notifications: NotificationRepo;
  ack: AckRepo;
  budget: BudgetRepo;
  proofCampaign?: ProofCampaignRepo;
  watchdog: WatchdogRepo;
  ticks: TickDedupeRepo;
  telegram?: TelegramRepo;
  alternativesCache?: AlternativesCacheRepo;
}

export function createInMemoryRepos(): RepoBundle {
  const risks = new InMemoryRiskRepo();
  const notifications = new InMemoryNotificationRepo();
  const ticks = new InMemoryTickDedupeRepo();
  const ack = new InMemoryAckRepo();
  const journeys = new InMemoryJourneyRepo({ risks, notifications, ticks, ack });
  const budget = new InMemoryBudgetRepo();
  return {
    journeys,
    snapshots: new InMemorySnapshotRepo(),
    risks,
    notifications,
    ack,
    budget,
    proofCampaign: new InMemoryProofCampaignRepo(budget),
    watchdog: new InMemoryWatchdogRepo(),
    ticks,
    telegram: new InMemoryTelegramRepo(journeys),
    alternativesCache: new InMemoryAlternativesCacheRepo(),
  };
}
