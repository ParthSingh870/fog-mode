import type { Provenance } from '../types';

/**
 * Tunable risk-engine heuristics (labelled "our heuristic", not official railway standards).
 * Thresholds and buffers may be refined in Phase 6 backtesting and documented in docs/algorithm.md.
 */
export const ENGINE_CONFIG = {
  /** Uncertainty buffer (minutes) added per train leg based on data provenance tier. */
  tierBufferMinutes: {
    observed: 0,
    predicted: 3,
    derived: 8,
    scheduled: Number.POSITIVE_INFINITY,
  } satisfies Record<Provenance, number>,

  /** Horizon uncertainty buffer: clamp(0, 10, 0.05 * minutesUntilEtaA). */
  horizonBufferRate: 0.05,
  horizonBufferMinMinutes: 0,
  horizonBufferMaxMinutes: 10,

  /** Risk level lower bounds on pessimisticMarginMinutes (exact unrounded values). */
  thresholdsMinutes: {
    safeMin: 30,
    watchMin: 10,
    atRiskMin: 0,
  },

  /** Default stale-feed threshold when poll interval is not provided (minutes). */
  defaultStaleThresholdMinutes: 15,

  /** Maximum allowed future clock skew for source timestamps or observed events (minutes). */
  maxFutureClockSkewMinutes: 2,

  /** Allowed requiredTransferMinutes range (inclusive). */
  minTransferMinutes: 0,
  maxTransferMinutes: 240,

  /** Minimum difference (minutes) between timestamp-derived delay and reported delay to flag mismatch. */
  delayMismatchThresholdMinutes: 2,
} as const;
