import type {
  WatchdogDiagnosticStatus,
  WatchdogHealthSummary,
  WatchdogState,
} from '../../shared/types';

export interface WatchdogConfig {
  /** Max allowed age (seconds) since last worker heartbeat before worker_unavailable */
  workerStallSeconds?: number;
  /** Max allowed age (seconds) since last scheduler tick before scheduler_stopped */
  tickStallSeconds?: number;
  /** Whether a periodic scheduler tick is expected (false when worker has never run yet unless expected) */
  requireSchedulerTicks?: boolean;
}

export const WATCHDOG_DEFAULTS = {
  workerStallSeconds: 180,
  tickStallSeconds: 180,
} as const;

function ageInSeconds(nowMs: number, iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  return Math.max(0, Math.round((nowMs - ms) / 1000));
}

/**
 * Pure watchdog stall evaluator.
 * Differentiates:
 * - healthy_idle: worker & scheduler alive, 0 due journeys -> NOT stalled!
 * - healthy_active: worker & scheduler alive, active journeys processed cleanly
 * - worker_unavailable: worker heartbeat missing or older than workerStallSeconds
 * - scheduler_stopped: worker alive, but scheduler tick missing or older than tickStallSeconds
 * - worker_failing: worker alive & ticks arriving, but consecutive errors failing processing
 */
export function evaluateWatchdogHealth(
  state: WatchdogState,
  params: {
    nowIso: string;
    queueDepth?: number;
    config?: WatchdogConfig;
  }
): WatchdogHealthSummary {
  const nowMs = Date.parse(params.nowIso);
  const workerStallSeconds =
    params.config?.workerStallSeconds ?? WATCHDOG_DEFAULTS.workerStallSeconds;
  const tickStallSeconds =
    params.config?.tickStallSeconds ?? WATCHDOG_DEFAULTS.tickStallSeconds;
  const requireSchedulerTicks = params.config?.requireSchedulerTicks ?? true;

  const workerAge = ageInSeconds(nowMs, state.lastWorkerHeartbeatAt);
  const tickAge = ageInSeconds(nowMs, state.lastTickReceivedAt);
  const successAge = ageInSeconds(nowMs, state.lastSuccessfulProcessAt);

  let status: WatchdogDiagnosticStatus;
  let stalled = false;

  if (workerAge === undefined || workerAge > workerStallSeconds) {
    status = 'worker_unavailable';
    stalled = true;
  } else if (requireSchedulerTicks && (tickAge === undefined || tickAge > tickStallSeconds)) {
    status = 'scheduler_stopped';
    stalled = true;
  } else if (state.consecutiveErrors > 0) {
    status = 'worker_failing';
    stalled = true;
  } else {
    status = state.activeDueCount > 0 ? 'healthy_active' : 'healthy_idle';
    stalled = false;
  }

  return {
    status,
    stalled,
    ageSeconds: workerAge ?? tickAge ?? successAge,
    queueDepth: params.queueDepth,
    lastTickReceivedAt: state.lastTickReceivedAt,
    lastWorkerHeartbeatAt: state.lastWorkerHeartbeatAt,
    lastSuccessfulProcessAt: state.lastSuccessfulProcessAt,
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt,
  };
}
