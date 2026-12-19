import type { Provenance } from '../types';
import { ENGINE_CONFIG } from './config';

export const SEAT_DISCLAIMER =
  'Seat availability not verified. Book on the official railway platform.';

/**
 * Tunable alternatives heuristics (labelled "our heuristic", documented in docs/algorithm.md).
 * scheduledOnlyBufferMinutes is finite (15) instead of ENGINE_CONFIG.tierBufferMinutes.scheduled
 * (Number.POSITIVE_INFINITY) so scheduled-only backup trains stay finitely rankable and never yield NaN/-Infinity.
 */
export const ALTERNATIVES_CONFIG = {
  scheduledOnlyBufferMinutes: 15,
  tierBufferMinutes: {
    observed: ENGINE_CONFIG.tierBufferMinutes.observed,
    predicted: ENGINE_CONFIG.tierBufferMinutes.predicted,
    derived: ENGINE_CONFIG.tierBufferMinutes.derived,
    scheduled: 15,
  } satisfies Record<Provenance, number>,
  maxListed: 5,
  horizonHours: 12,
  terminalWindowMinutes: 180,
  horizonBufferRate: ENGINE_CONFIG.horizonBufferRate,
  horizonBufferMinMinutes: ENGINE_CONFIG.horizonBufferMinMinutes,
  horizonBufferMaxMinutes: ENGINE_CONFIG.horizonBufferMaxMinutes,
  thresholdsMinutes: {
    safeMin: ENGINE_CONFIG.thresholdsMinutes.safeMin,
    watchMin: ENGINE_CONFIG.thresholdsMinutes.watchMin,
  },
  maxFutureClockSkewMinutes: ENGINE_CONFIG.maxFutureClockSkewMinutes,
} as const;
