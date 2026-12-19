import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  B4_PROOF_MAX_CAP,
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type BudgetState,
  type ProofCampaignMetadataFile,
  type ProofCampaignRecord,
  type ProofCampaignRepo,
  type ProofRequestCategory,
} from '../../shared/types';
import { resolveBudgetCycleKey, toUtcIso } from '../repositories/timeUtils';
import { toIstIso } from './normaliser';

export const DEFAULT_B4_CAMPAIGN_KEY = 'B4';
export const DEFAULT_B4_MIN_REQUEST_INTERVAL_MS = 2200;
export const DEFAULT_PROOF_METADATA_RELATIVE_PATH = path.join(
  'backend',
  'samples',
  'private',
  'live-proof-run.json'
);

const VALID_PATH_CATEGORIES: readonly ProofRequestCategory[] = [
  'monitoring',
  'alternatives',
  'preflight',
  'other',
];

function makeAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function sleepWithAbort(
  ms: number,
  sleepImpl: (durationMs: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw makeAbortError('Request aborted before pacing wait');
  }
  if (!signal) {
    await sleepImpl(ms);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortError('Request aborted during pacing wait'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    sleepImpl(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Serializes HTTP request launches cleanly within a single provider instance so
 * parallel calls (`Promise.all`) never burst concurrently past `minIntervalMs`
 * and cancelled callers abort before consuming quota.
 */
export class InstanceRequestPacer {
  private tail: Promise<void> = Promise.resolve();
  private lastAttemptStartMs = -Infinity;

  constructor(
    private readonly minIntervalMs: number,
    private readonly nowMs: () => number,
    private readonly sleepImpl: (ms: number) => Promise<void>
  ) {}

  async runPacedAttempt<T>(
    reserveBeforeDispatch: () => Promise<void>,
    dispatchHttp: () => T,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw makeAbortError('Request aborted before pacing');
    }
    if (this.minIntervalMs <= 0) {
      await reserveBeforeDispatch();
      return dispatchHttp();
    }

    let dispatchResult!: T;
    const myTurn = this.tail.then(async () => {
      if (signal?.aborted) {
        throw makeAbortError('Request aborted before pacing');
      }
      if (this.lastAttemptStartMs !== -Infinity) {
        const current = this.nowMs();
        const earliest = this.lastAttemptStartMs + this.minIntervalMs;
        const waitMs = Math.max(0, earliest - current);
        if (waitMs > 0) {
          await sleepWithAbort(waitMs, this.sleepImpl, signal);
        }
        if (signal?.aborted) {
          throw makeAbortError('Request aborted during pacing');
        }
      }
      await reserveBeforeDispatch();
      this.lastAttemptStartMs = this.nowMs();
      dispatchResult = dispatchHttp();
    });

    this.tail = myTurn.catch(() => {});
    await myTurn;
    return dispatchResult;
  }
}

export function validatePersistedCampaignRecord(
  raw: unknown,
  expectedCampaignKey = DEFAULT_B4_CAMPAIGN_KEY
): ProofCampaignRecord {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Corrupt proof campaign record: expected object.');
  }
  const rec = raw as Record<string, unknown>;
  const campaignKey = typeof rec.campaignKey === 'string' ? rec.campaignKey.trim().toUpperCase() : '';
  if (!campaignKey || campaignKey !== expectedCampaignKey.trim().toUpperCase()) {
    throw new Error(`Corrupt proof campaign campaignKey "${String(rec.campaignKey)}".`);
  }
  const status = rec.status;
  if (status !== 'OPEN' && status !== 'CLOSED') {
    throw new Error(`Corrupt proof campaign status "${String(status)}".`);
  }
  const runId = typeof rec.runId === 'string' ? rec.runId.trim() : '';
  const cycleKey = typeof rec.cycleKey === 'string' ? rec.cycleKey.trim() : '';
  if (!runId || !cycleKey) {
    throw new Error('Corrupt proof campaign metadata: missing runId or cycleKey.');
  }
  if (typeof rec.cap !== 'number' || !Number.isInteger(rec.cap) || rec.cap < 1 || rec.cap > B4_PROOF_MAX_CAP) {
    throw new Error(`Corrupt proof campaign cap "${String(rec.cap)}".`);
  }
  if (
    typeof rec.usedAttempts !== 'number' ||
    !Number.isInteger(rec.usedAttempts) ||
    rec.usedAttempts < 0
  ) {
    throw new Error(`Corrupt proof campaign usedAttempts "${String(rec.usedAttempts)}".`);
  }
  if (
    typeof rec.baselineMonthlyUsed !== 'number' ||
    !Number.isInteger(rec.baselineMonthlyUsed) ||
    rec.baselineMonthlyUsed < 0
  ) {
    throw new Error(
      `Corrupt proof campaign baselineMonthlyUsed "${String(rec.baselineMonthlyUsed)}".`
    );
  }
  if (typeof rec.byPath !== 'object' || rec.byPath === null || Array.isArray(rec.byPath)) {
    throw new Error('Corrupt proof campaign byPath counter map.');
  }
  const rawByPath = rec.byPath as Record<string, unknown>;
  const byPath: Record<ProofRequestCategory, number> = {
    monitoring: 0,
    alternatives: 0,
    preflight: 0,
    other: 0,
  };
  let byPathSum = 0;
  for (const [k, v] of Object.entries(rawByPath)) {
    if (!(VALID_PATH_CATEGORIES as readonly string[]).includes(k)) {
      throw new Error(`Corrupt proof campaign byPath contains unexpected category "${k}".`);
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      throw new Error(`Corrupt proof campaign byPath.${k} value "${String(v)}".`);
    }
    byPath[k as ProofRequestCategory] = v;
    byPathSum += v;
  }
  if (byPathSum !== rec.usedAttempts) {
    throw new Error(
      `Inconsistent proof campaign counters: sum(byPath)=${byPathSum} != usedAttempts=${rec.usedAttempts}.`
    );
  }

  return {
    campaignKey,
    runId,
    status,
    cap: rec.cap,
    usedAttempts: rec.usedAttempts,
    cycleKey,
    baselineMonthlyUsed: rec.baselineMonthlyUsed,
    budgetLimit:
      typeof rec.budgetLimit === 'number' && Number.isFinite(rec.budgetLimit)
        ? rec.budgetLimit
        : DEFAULT_BUDGET_LIMIT,
    reserveFloor:
      typeof rec.reserveFloor === 'number' && Number.isFinite(rec.reserveFloor)
        ? rec.reserveFloor
        : DEFAULT_RESERVE_FLOOR,
    byPath,
    lastCategory:
      typeof rec.lastCategory === 'string' &&
      (VALID_PATH_CATEGORIES as readonly string[]).includes(rec.lastCategory)
        ? (rec.lastCategory as ProofRequestCategory)
        : undefined,
    startedAtUtc: String(rec.startedAtUtc ?? ''),
    endedAtUtc: typeof rec.endedAtUtc === 'string' ? rec.endedAtUtc : undefined,
    updatedAtUtc: String(rec.updatedAtUtc ?? ''),
    endReason: typeof rec.endReason === 'string' ? rec.endReason : undefined,
  };
}

export function resolveCampaignReopenCounters(params: {
  existing: unknown | null;
  campaignKey: string;
  requestedCap: number;
  requestedCycleKey: string;
  currentBudgetUsed: number;
}): {
  priorRecord: ProofCampaignRecord | null;
  usedAttempts: number;
  byPath: Record<ProofRequestCategory, number>;
  baselineMonthlyUsed: number;
} {
  if (!params.existing) {
    return {
      priorRecord: null,
      usedAttempts: 0,
      byPath: { monitoring: 0, alternatives: 0, preflight: 0, other: 0 },
      baselineMonthlyUsed: params.currentBudgetUsed,
    };
  }

  const prior = validatePersistedCampaignRecord(params.existing, params.campaignKey);
  if (prior.status === 'OPEN') {
    throw new Error(
      `Proof campaign "${prior.campaignKey}" is already OPEN (runId=${prior.runId}). End it before beginning a new run.`
    );
  }

  if (prior.cycleKey === params.requestedCycleKey) {
    if (params.currentBudgetUsed < prior.baselineMonthlyUsed) {
      throw new Error(
        `Monthly budget usage (${params.currentBudgetUsed}) is below previous baseline (${prior.baselineMonthlyUsed}) for cycle ${params.requestedCycleKey}. Refusing campaign reopen.`
      );
    }
    if (prior.usedAttempts >= params.requestedCap || prior.usedAttempts >= B4_PROOF_MAX_CAP) {
      throw new Error(
        `Cannot begin proof campaign with cap ${params.requestedCap}: cycle ${params.requestedCycleKey} already consumed ${prior.usedAttempts} cumulative B4 attempt(s).`
      );
    }
    return {
      priorRecord: prior,
      usedAttempts: prior.usedAttempts,
      byPath: {
        monitoring: prior.byPath.monitoring ?? 0,
        alternatives: prior.byPath.alternatives ?? 0,
        preflight: prior.byPath.preflight ?? 0,
        other: prior.byPath.other ?? 0,
      },
      baselineMonthlyUsed: params.currentBudgetUsed,
    };
  }

  return {
    priorRecord: prior,
    usedAttempts: 0,
    byPath: { monitoring: 0, alternatives: 0, preflight: 0, other: 0 },
    baselineMonthlyUsed: params.currentBudgetUsed,
  };
}

const FORBIDDEN_METADATA_KEYS = new Set([
  'apiKey',
  'apikey',
  'railradarApiKey',
  'token',
  'botToken',
  'telegramBotToken',
  'secret',
  'password',
  'chatId',
  'telegramChatId',
  'deepLink',
  'telegramDeepLink',
  'authorization',
]);

export const ProofCampaignMetadataSchema = z
  .object({
    campaignKey: z.string().trim().min(1).max(32),
    runId: z.string().trim().min(1).max(128),
    status: z.enum(['OPEN', 'CLOSED']),
    cap: z.number().int().min(1).max(B4_PROOF_MAX_CAP),
    cycleKey: z.string().trim().min(4).max(32),
    baselineMonthlyUsed: z.number().int().min(0),
    tableName: z.string().trim().min(1).max(128),
    startedAtUtc: z.string().trim().min(1),
    endedAtUtc: z.string().trim().min(1).optional(),
    endReason: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export function resolveDefaultProofMetadataPath(): string {
  return path.resolve(process.cwd(), DEFAULT_PROOF_METADATA_RELATIVE_PATH);
}

export function isProofModeExplicitlyRequested(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    (env.FOGMODE_B4_PROOF ?? '').trim().toLowerCase() === 'true' ||
    Boolean((env.FOGMODE_B4_PROOF_RUN_ID ?? '').trim())
  );
}

export function hasNoForbiddenSecretFields(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (FORBIDDEN_METADATA_KEYS.has(key)) return false;
  }
  return true;
}

export type ProofMetadataReadResult =
  | { status: 'ABSENT' }
  | { status: 'VALID'; metadata: ProofCampaignMetadataFile }
  | { status: 'INVALID'; error: string };

export function readProofMetadataFile(
  filePath = resolveDefaultProofMetadataPath()
): ProofMetadataReadResult {
  if (!existsSync(filePath)) {
    return { status: 'ABSENT' };
  }
  try {
    const rawText = readFileSync(filePath, 'utf8');
    const parsedJson = JSON.parse(rawText) as unknown;
    if (!hasNoForbiddenSecretFields(parsedJson)) {
      return { status: 'INVALID', error: 'Proof metadata contains forbidden credential fields.' };
    }
    const parsed = ProofCampaignMetadataSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return { status: 'INVALID', error: 'Proof metadata schema validation failed.' };
    }
    return { status: 'VALID', metadata: parsed.data };
  } catch (err) {
    return {
      status: 'INVALID',
      error: err instanceof Error ? err.message : 'Unable to read proof metadata file.',
    };
  }
}

export function writeProofMetadataFile(
  metadata: ProofCampaignMetadataFile,
  filePath = resolveDefaultProofMetadataPath()
): string {
  if (!hasNoForbiddenSecretFields(metadata)) {
    throw new Error('Refusing to write forbidden credential fields to proof metadata.');
  }
  const validated = ProofCampaignMetadataSchema.parse(metadata);
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, resolved);
  return resolved;
}

export interface ProofRequestGuardOptions {
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  campaignKey?: string;
  expectedRunId?: string;
  requireActiveCampaign?: boolean;
  /** Pass `null` in unit tests to skip reading `backend/samples/private/live-proof-run.json`. */
  metadataPath?: string | null;
  requireMetadataFile?: boolean;
  enableLiveRailRadar?: boolean;
  maxRequests?: number;
  category: ProofRequestCategory;
  nowIso?: () => string;
}

/**
 * Single authoritative BudgetRepo decorator for all LIVE RailRadar HTTP attempts.
 * Enforces explicit live opt-in unconditionally, optional per-operation maxRequests limit,
 * and atomic B4 campaign cap (<= 40 cumulative per cycle) + metadata consistency.
 */
export class ProofRequestGuard implements BudgetRepo {
  public lastDenialReason?: string;
  public reservedCount = 0;
  private readonly campaignKey: string;
  private readonly hasExplicitExpectedRunId: boolean;
  private latchedCampaignRunId?: string;
  private consumeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ProofRequestGuardOptions) {
    this.campaignKey = (options.campaignKey ?? DEFAULT_B4_CAMPAIGN_KEY).trim().toUpperCase() || 'B4';
    const optRunId = (options.expectedRunId ?? '').trim() || undefined;
    const envRunId = (process.env.FOGMODE_B4_PROOF_RUN_ID ?? '').trim() || undefined;
    this.hasExplicitExpectedRunId = Boolean(optRunId);
    const initialRunId = optRunId ?? envRunId;
    if (initialRunId) {
      this.latchedCampaignRunId = initialRunId;
    }
  }

  get configOptions(): Readonly<ProofRequestGuardOptions> {
    return this.options;
  }

  get boundCampaignRunId(): string | undefined {
    return this.latchedCampaignRunId;
  }

  get(cycleKey: string, limit?: number, reserveFloor?: number): Promise<BudgetState> {
    return this.options.budgetRepo.get(cycleKey, limit, reserveFloor);
  }

  syncFromProvider(params: {
    cycleKey: string;
    used: number;
    limit: number;
    reserveFloor?: number;
    syncedAtIso: string;
  }): Promise<{ updated: boolean; reason?: string; state: BudgetState }> {
    return this.options.budgetRepo.syncFromProvider(params);
  }

  tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): Promise<{ allowed: boolean; reason?: string; state: BudgetState }> {
    // Serialize calls per guard instance so concurrent first-use checks cannot
    // race and bind the same guard to different campaigns.
    const run = this.consumeQueue.then(() =>
      this.tryConsumeSerialized(cycleKey, limit, reserveFloor, options)
    );
    this.consumeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async tryConsumeSerialized(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): Promise<{ allowed: boolean; reason?: string; state: BudgetState }> {
    const deny = async (
      reason: string,
      knownState?: BudgetState
    ): Promise<{ allowed: boolean; reason: string; state: BudgetState }> => {
      this.lastDenialReason = reason;
      const state =
        knownState ??
        (await this.options.budgetRepo.get(
          cycleKey,
          limit,
          Math.max(DEFAULT_RESERVE_FLOOR, reserveFloor)
        ));
      return { allowed: false, reason, state };
    };

    if (this.options.maxRequests !== undefined && this.reservedCount >= this.options.maxRequests) {
      return deny('OPERATION_REQUEST_CAP_REACHED');
    }

    const liveEnabled =
      this.options.enableLiveRailRadar ??
      (process.env.FOGMODE_ENABLE_LIVE_RAILRADAR ?? '').trim().toLowerCase() === 'true';

    if (!liveEnabled) {
      return deny('LIVE_OPT_IN_DISABLED');
    }

    const runtimeEnvRunId = (process.env.FOGMODE_B4_PROOF_RUN_ID ?? '').trim() || undefined;
    if (
      !this.hasExplicitExpectedRunId &&
      this.latchedCampaignRunId &&
      runtimeEnvRunId &&
      runtimeEnvRunId !== this.latchedCampaignRunId
    ) {
      return deny('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    }

    const campaignRepo = this.options.proofCampaignRepo;
    const expectedRunId = this.latchedCampaignRunId ?? runtimeEnvRunId;
    const explicitRequired = Boolean(
      this.options.requireActiveCampaign ||
        expectedRunId ||
        this.latchedCampaignRunId ||
        (process.env.FOGMODE_B4_PROOF ?? '').trim().toLowerCase() === 'true'
    );

    const metaPath = this.options.metadataPath;
    const metaResult: ProofMetadataReadResult =
      typeof metaPath === 'string' && metaPath.length > 0
        ? readProofMetadataFile(metaPath)
        : { status: 'ABSENT' };

    if (!campaignRepo) {
      if (
        explicitRequired ||
        metaResult.status === 'INVALID' ||
        (metaResult.status === 'VALID' && metaResult.metadata.status === 'OPEN')
      ) {
        return deny('PROOF_CAMPAIGN_REPO_UNAVAILABLE');
      }
      const res = await this.options.budgetRepo.tryConsume(cycleKey, limit, reserveFloor, {
        ...options,
        rejectIfProofCampaignOpen: true,
        campaignKey: this.campaignKey,
      });
      if (res.allowed) {
        this.reservedCount += 1;
        this.lastDenialReason = undefined;
      } else {
        this.lastDenialReason = res.reason ?? 'BUDGET_PROTECTED';
      }
      return res;
    }

    const campaign = await campaignRepo.get(this.campaignKey);

    const enforceCampaign =
      explicitRequired ||
      campaign?.status === 'OPEN' ||
      metaResult.status === 'INVALID' ||
      (metaResult.status === 'VALID' && metaResult.metadata.status === 'OPEN');

    if (!enforceCampaign) {
      const res = await this.options.budgetRepo.tryConsume(cycleKey, limit, reserveFloor, {
        ...options,
        rejectIfProofCampaignOpen: true,
        campaignKey: this.campaignKey,
      });
      if (res.allowed) {
        this.reservedCount += 1;
        this.lastDenialReason = undefined;
      } else {
        this.lastDenialReason = res.reason ?? 'BUDGET_PROTECTED';
      }
      return res;
    }

    if (reserveFloor < DEFAULT_RESERVE_FLOOR) {
      return deny('BUDGET_RESERVE_VIOLATED');
    }

    if (!campaign) {
      return deny('PROOF_CAMPAIGN_MISSING');
    }

    if (campaign.status !== 'OPEN') {
      return deny('PROOF_CAMPAIGN_CLOSED');
    }

    const candidateRunId = campaign.runId.trim();
    if (!candidateRunId) {
      return deny('PROOF_CAMPAIGN_INVALID');
    }

    if (expectedRunId && candidateRunId !== expectedRunId) {
      return deny('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    }

    if (campaign.cycleKey !== cycleKey) {
      return deny('PROOF_CAMPAIGN_CYCLE_MISMATCH');
    }

    if (metaResult.status === 'INVALID') {
      return deny('PROOF_METADATA_INVALID');
    }

    if (this.options.requireMetadataFile && metaResult.status === 'ABSENT') {
      return deny('PROOF_METADATA_MISSING');
    }

    if (metaResult.status === 'VALID') {
      const m = metaResult.metadata;
      const metadataMatches =
        m.campaignKey === campaign.campaignKey &&
        m.runId === campaign.runId &&
        m.status === 'OPEN' &&
        m.cap === campaign.cap &&
        m.cap <= B4_PROOF_MAX_CAP &&
        m.cycleKey === campaign.cycleKey &&
        m.baselineMonthlyUsed === campaign.baselineMonthlyUsed;
      if (!metadataMatches) {
        return deny('PROOF_METADATA_MISMATCH');
      }
    }

    // Bind the authoritative transaction to either the previously bound runId or the
    // validated candidate runId so campaign replacement mid-flight fails atomically.
    const targetRunId = expectedRunId ?? candidateRunId;
    const nowUtc = toUtcIso((this.options.nowIso ? this.options.nowIso() : new Date().toISOString()));
    const txRes = await campaignRepo.tryConsumeWithBudget({
      campaignKey: this.campaignKey,
      expectedRunId: targetRunId,
      cycleKey,
      limit,
      reserveFloor: Math.max(DEFAULT_RESERVE_FLOOR, reserveFloor),
      category: this.options.category,
      nowUtcIso: nowUtc,
    });

    if (!this.latchedCampaignRunId) {
      if (txRes.allowed) {
        const confirmedRunId = txRes.campaign?.runId?.trim();
        if (confirmedRunId && confirmedRunId !== targetRunId) {
          this.latchedCampaignRunId = targetRunId;
          return deny('PROOF_CAMPAIGN_RUN_ID_MISMATCH', txRes.budgetState);
        }
        this.latchedCampaignRunId = confirmedRunId || targetRunId;
      } else if (
        txRes.reason === 'PROOF_CAMPAIGN_RUN_ID_MISMATCH' ||
        txRes.reason === 'PROOF_CAMPAIGN_CLOSED' ||
        txRes.reason === 'PROOF_CAMPAIGN_CAP_REACHED' ||
        txRes.reason === 'MONTHLY_BUDGET_EXHAUSTED'
      ) {
        this.latchedCampaignRunId = targetRunId;
      }
    }

    if (!txRes.allowed) {
      return deny(txRes.reason ?? 'PROOF_CAMPAIGN_DENIED', txRes.budgetState);
    }

    this.reservedCount += 1;
    this.lastDenialReason = undefined;
    return {
      allowed: true,
      state: txRes.budgetState,
    };
  }
}

export function generateProofRunId(now: Date = new Date()): string {
  const isoCompact = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `b4_${isoCompact}_${randomUUID().slice(0, 6)}`;
}

export interface BeginProofCampaignOptions {
  cap?: number;
  confirm?: boolean;
  tableName?: string;
  campaignKey?: string;
  budgetLimit?: number;
  reserveFloor?: number;
  resetDayOfMonth?: number;
  runId?: string;
}

export interface BeginProofCampaignDeps {
  budgetRepo: BudgetRepo;
  proofCampaignRepo: ProofCampaignRepo;
  metadataPath?: string | null;
  now?: () => Date;
}

export async function beginProofCampaign(
  options: BeginProofCampaignOptions,
  deps: BeginProofCampaignDeps
): Promise<{
  status: 'OPEN';
  campaign: ProofCampaignRecord;
  budgetState: BudgetState;
  effectiveAllowance: number;
  metadataPath: string | null;
  windowsCmdEnv: string[];
}> {
  if (!options.confirm) {
    throw new Error('Refusing proof:begin without explicit --confirm flag.');
  }
  if (options.runId !== undefined && !options.runId.trim()) {
    throw new Error('Invalid explicit runId: must be a non-empty string when supplied.');
  }
  const cap = options.cap ?? B4_PROOF_MAX_CAP;
  if (!Number.isInteger(cap) || cap < 1 || cap > B4_PROOF_MAX_CAP) {
    throw new Error(`Invalid --cap "${cap}". Must be an integer between 1 and ${B4_PROOF_MAX_CAP}.`);
  }
  const reserveFloor = Math.max(DEFAULT_RESERVE_FLOOR, options.reserveFloor ?? DEFAULT_RESERVE_FLOOR);
  const budgetLimit = options.budgetLimit ?? DEFAULT_BUDGET_LIMIT;
  const resetDay = options.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const nowDate = deps.now ? deps.now() : new Date();
  const nowUtc = toUtcIso(nowDate.toISOString());
  const nowIst = toIstIso(nowUtc);
  const cycleKey = resolveBudgetCycleKey(nowIst, resetDay);
  const runId = (options.runId ?? generateProofRunId(nowDate)).trim();
  const tableName = (options.tableName ?? process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';

  const { campaign, budgetState } = await deps.proofCampaignRepo.begin({
    campaignKey: options.campaignKey ?? DEFAULT_B4_CAMPAIGN_KEY,
    runId,
    cap,
    cycleKey,
    budgetLimit,
    reserveFloor,
    nowUtcIso: nowUtc,
  });

  let writtenPath: string | null = null;
  if (deps.metadataPath !== null) {
    const targetPath = deps.metadataPath ?? resolveDefaultProofMetadataPath();
    try {
      writtenPath = writeProofMetadataFile(
        {
          campaignKey: campaign.campaignKey,
          runId: campaign.runId,
          status: 'OPEN',
          cap: campaign.cap,
          cycleKey: campaign.cycleKey,
          baselineMonthlyUsed: campaign.baselineMonthlyUsed,
          tableName,
          startedAtUtc: campaign.startedAtUtc,
        },
        targetPath
      );
    } catch (metaErr) {
      const detail = metaErr instanceof Error ? metaErr.message : String(metaErr);
      let rollbackOk = false;
      try {
        const closed = await deps.proofCampaignRepo.end({
          campaignKey: campaign.campaignKey,
          runId: campaign.runId,
          nowUtcIso: nowUtc,
          endReason: 'METADATA_WRITE_FAILED_ROLLBACK',
        });
        rollbackOk = closed?.status === 'CLOSED';
      } catch {
        rollbackOk = false;
      }
      throw new Error(
        `Failed writing local proof metadata file (${detail}). ${
          rollbackOk
            ? `Campaign ${campaign.runId} was closed cleanly without resetting cumulative attempts (${campaign.usedAttempts}). Inspect disk permissions and re-run proof:begin.`
            : `CRITICAL: Failed closing DB campaign ${campaign.runId} after metadata error. Do NOT reset counters; run "npm run proof:end -- --confirm --run-id ${campaign.runId}" and inspect "npm run proof:status".`
        }`
      );
    }
  }

  const remainingCampaign = Math.max(0, campaign.cap - campaign.usedAttempts);
  return {
    status: 'OPEN',
    campaign,
    budgetState,
    effectiveAllowance: Math.max(0, Math.min(remainingCampaign, budgetState.usableRemaining)),
    metadataPath: writtenPath,
    windowsCmdEnv: [
      'set FOGMODE_B4_PROOF=true',
      `set FOGMODE_B4_PROOF_RUN_ID=${campaign.runId}`,
    ],
  };
}

export interface EndProofCampaignOptions {
  confirm?: boolean;
  campaignKey?: string;
  runId?: string;
  endReason?: string;
}

export interface EndProofCampaignDeps {
  proofCampaignRepo: ProofCampaignRepo;
  metadataPath?: string | null;
  now?: () => Date;
}

export async function endProofCampaign(
  options: EndProofCampaignOptions,
  deps: EndProofCampaignDeps
): Promise<{
  status: 'CLOSED' | 'ABSENT';
  campaign: ProofCampaignRecord | null;
  metadataPath: string | null;
}> {
  const nowDate = deps.now ? deps.now() : new Date();
  const nowUtc = toUtcIso(nowDate.toISOString());
  const ended = await deps.proofCampaignRepo.end({
    campaignKey: options.campaignKey ?? DEFAULT_B4_CAMPAIGN_KEY,
    runId: options.runId,
    nowUtcIso: nowUtc,
    endReason: options.endReason ?? 'OPERATOR_ENDED',
  });

  let writtenPath: string | null = null;
  if (deps.metadataPath !== null) {
    const targetPath = deps.metadataPath ?? resolveDefaultProofMetadataPath();
    const existingMeta = readProofMetadataFile(targetPath);
    try {
      if (ended) {
        writtenPath = writeProofMetadataFile(
          {
            campaignKey: ended.campaignKey,
            runId: ended.runId,
            status: 'CLOSED',
            cap: ended.cap,
            cycleKey: ended.cycleKey,
            baselineMonthlyUsed: ended.baselineMonthlyUsed,
            tableName:
              existingMeta.status === 'VALID'
                ? existingMeta.metadata.tableName
                : (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode',
            startedAtUtc: ended.startedAtUtc,
            endedAtUtc: ended.endedAtUtc ?? nowUtc,
            endReason: ended.endReason ?? 'OPERATOR_ENDED',
          },
          targetPath
        );
      } else if (existingMeta.status === 'VALID' && existingMeta.metadata.status === 'OPEN') {
        writtenPath = writeProofMetadataFile(
          {
            ...existingMeta.metadata,
            status: 'CLOSED',
            endedAtUtc: nowUtc,
            endReason: options.endReason ?? 'OPERATOR_ENDED',
          },
          targetPath
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Campaign ${ended?.runId ?? 'ABSENT'} is CLOSED in DB with cumulative attempts preserved (${ended?.usedAttempts ?? 0}), but updating metadata file failed (${detail}).`
      );
    }
  }

  return {
    status: ended ? 'CLOSED' : 'ABSENT',
    campaign: ended,
    metadataPath: writtenPath,
  };
}
