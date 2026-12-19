import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type ProofCampaignRepo,
} from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { toIstIso } from './normaliser';
import {
  DEFAULT_B4_MIN_REQUEST_INTERVAL_MS,
  isProofModeExplicitlyRequested,
} from './proofCampaign';
import {
  LiveRailRadarProvider,
  RecordedProvider,
  SimulatedProvider,
  type SnapshotProvider,
} from './snapshotProviders';

export type ProviderMode = 'recorded' | 'simulated' | 'live';

export interface ResolveProviderOptions {
  providerMode?: string;
  defaultMode?: ProviderMode;
  profile?: string;
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  apiKey?: string;
  enableLiveRailRadar?: boolean;
  samplesDir?: string;
  simulatedProvider?: SnapshotProvider;
  fetchImpl?: typeof fetch;
  resetDayOfMonth?: number;
  budgetLimit?: number;
  reserveFloor?: number;
  maxRetries?: number;
  retryOn429?: boolean;
  minRequestIntervalMs?: number;
  nowIso?: string;
}

const PLACEHOLDER_KEY_PATTERN =
  /^(replace|your_|changeme|<.*>|none|unset|dummy|placeholder|sample)/i;

export function isValidNonPlaceholderApiKey(rawKey: string | undefined): boolean {
  const trimmed = (rawKey ?? '').trim();
  if (!trimmed) return false;
  if (PLACEHOLDER_KEY_PATTERN.test(trimmed)) return false;
  return true;
}

/**
 * Shared, explicit snapshot provider resolution for both AWS Lambda handlers and local SQS workers.
 * - Keeps live RailRadar monitoring disabled unless explicitly requested, opted in, keyed, and synced.
 * - Never silently substitutes recorded or simulated data when live mode is requested.
 * - Rejects private recorded and simulated providers when running in production mode.
 */
export async function resolveSnapshotProvider(
  options: ResolveProviderOptions
): Promise<SnapshotProvider> {
  const profile = (options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const explicitMode = (options.providerMode ?? process.env.FOGMODE_PROVIDER ?? '')
    .trim()
    .toLowerCase();

  const fallbackDefault: ProviderMode =
    profile === 'prod' ? 'live' : (options.defaultMode ?? 'recorded');
  const rawMode = explicitMode || fallbackDefault;

  if (rawMode !== 'recorded' && rawMode !== 'simulated' && rawMode !== 'live') {
    throw new Error(`Unsupported FOGMODE_PROVIDER "${rawMode}"; expected live, recorded, or simulated.`);
  }

  if (profile === 'prod' && rawMode !== 'live') {
    throw new Error(
      `Snapshot provider mode "${rawMode}" is prohibited when FOGMODE_PROFILE=prod; only "live" is permitted.`
    );
  }

  if (rawMode === 'recorded') {
    return new RecordedProvider(options.samplesDir);
  }

  if (rawMode === 'simulated') {
    return options.simulatedProvider ?? new SimulatedProvider();
  }

  // Live mode gates: fail closed without fallback to recorded or simulated providers
  const liveEnabled =
    options.enableLiveRailRadar ?? process.env.FOGMODE_ENABLE_LIVE_RAILRADAR === 'true';
  if (!liveEnabled) {
    throw new Error(
      'Live RailRadar monitoring requires explicit FOGMODE_ENABLE_LIVE_RAILRADAR=true opt-in.'
    );
  }

  const apiKey = (options.apiKey ?? process.env.RAILRADAR_API_KEY ?? '').trim();
  if (!isValidNonPlaceholderApiKey(apiKey)) {
    throw new Error(
      'Live RailRadar monitoring requires a valid, non-placeholder RAILRADAR_API_KEY.'
    );
  }

  const resetDay =
    options.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const cycleKey = resolveBudgetCycleKey(nowIso, resetDay);
  const budgetLimit = options.budgetLimit ?? DEFAULT_BUDGET_LIMIT;
  const reserveFloor = Math.max(
    DEFAULT_RESERVE_FLOOR,
    options.reserveFloor ?? DEFAULT_RESERVE_FLOOR
  );

  const budgetState = await options.budgetRepo.get(cycleKey, budgetLimit, reserveFloor);
  if (!budgetState.isSynced) {
    throw new Error(
      `Live RailRadar monitoring requires synchronized API budget for cycle ${cycleKey} before starting.`
    );
  }

  const activeCampaign = options.proofCampaignRepo
    ? await options.proofCampaignRepo.get('B4')
    : null;
  const explicitOrEnvRunId =
    (options.proofRunId ?? process.env.FOGMODE_B4_PROOF_RUN_ID ?? '').trim() || undefined;
  const boundRunId =
    explicitOrEnvRunId ?? (activeCampaign?.status === 'OPEN' ? activeCampaign.runId : undefined);
  const inProofMode = Boolean(
    options.requireProofCampaign ||
      boundRunId ||
      isProofModeExplicitlyRequested() ||
      activeCampaign?.status === 'OPEN'
  );

  return new LiveRailRadarProvider({
    budgetRepo: options.budgetRepo,
    proofCampaignRepo: options.proofCampaignRepo,
    proofRunId: boundRunId,
    requireProofCampaign: options.requireProofCampaign ?? activeCampaign?.status === 'OPEN',
    proofMetadataPath: options.proofMetadataPath,
    requireProofMetadataFile: options.requireProofMetadataFile,
    enableLiveRailRadar: liveEnabled,
    requestCategory: 'monitoring',
    apiKey,
    budgetLimit,
    reserveFloor,
    resetDayOfMonth: resetDay,
    maxRetries: options.maxRetries ?? (inProofMode ? 0 : undefined),
    retryOn429: options.retryOn429 ?? (inProofMode ? false : undefined),
    minRequestIntervalMs:
      options.minRequestIntervalMs ?? (inProofMode ? DEFAULT_B4_MIN_REQUEST_INTERVAL_MS : 0),
    fetchImpl: options.fetchImpl,
  });
}
