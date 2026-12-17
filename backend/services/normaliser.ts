import { z } from 'zod';
import type {
  DataLabel,
  Provenance,
  StationCall,
  TimePoint,
  TrainSnapshot,
} from '../../shared/types';

/**
 * Tolerant Zod schema for RailRadar `/v1/trains/{number}/live` responses.
 * Unknown fields are preserved via `.passthrough()` so upstream additions never crash ingestion.
 */
const RailRadarRouteStopSchema = z
  .object({
    sequence: z.number().optional(),
    stationCode: z.string().trim().min(1),
    stationName: z.string().trim().optional(),
    isHalt: z.boolean().optional(),
    status: z.string().trim().optional(),
    scheduledArrival: z.string().trim().nullable().optional(),
    scheduledDeparture: z.string().trim().nullable().optional(),
    actualArrival: z.string().trim().nullable().optional(),
    actualDeparture: z.string().trim().nullable().optional(),
    predictedArrival: z.string().trim().nullable().optional(),
    predictedDeparture: z.string().trim().nullable().optional(),
    estimatedArrival: z.string().trim().nullable().optional(),
    estimatedDeparture: z.string().trim().nullable().optional(),
    expectedArrival: z.string().trim().nullable().optional(),
    expectedDeparture: z.string().trim().nullable().optional(),
    arrivalDay: z.number().optional(),
    departureDay: z.number().optional(),
    delayArrival: z.number().nullable().optional(),
    delayDeparture: z.number().nullable().optional(),
    platform: z.string().trim().nullable().optional(),
    scheduledPlatform: z.string().trim().nullable().optional(),
    provenance: z.string().trim().optional(),
    cancelled: z.boolean().optional(),
    terminated: z.boolean().optional(),
  })
  .passthrough();

export const RailRadarLiveResponseSchema = z
  .object({
    success: z.boolean(),
    data: z
      .object({
        trainNumber: z.string().trim().min(1),
        trainName: z.string().trim().optional(),
        startDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
        lastUpdatedAt: z.string().trim().optional(),
        status: z.string().trim().optional(),
        isLive: z.boolean().optional(),
        delayMinutes: z.number().nullable().optional(),
        route: z.array(RailRadarRouteStopSchema).default([]),
      })
      .passthrough(),
  })
  .passthrough();

export type RailRadarLiveResponse = z.infer<typeof RailRadarLiveResponseSchema>;
type RawRouteStop = z.infer<typeof RailRadarRouteStopSchema>;

export interface NormaliseOptions {
  label?: DataLabel;
  source?: 'railradar' | 'recorded' | 'simulated';
  fetchedAt?: string;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Formats an ISO-8601 timestamp into an explicit `+05:30` IST ISO string.
 * Leaves timestamps that already carry `+05:30` untouched.
 */
export function toIstIso(input: string): string {
  const trimmed = input.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+05:30$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid ISO timestamp in railway payload: "${trimmed}"`);
  }
  const ist = new Date(parsed + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}` +
    `T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}+05:30`
  );
}

function mapRawProvenance(raw?: string): Provenance | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'observed' || v === 'actual') return 'observed';
  if (v === 'predicted' || v === 'estimated' || v === 'expected') return 'predicted';
  if (v === 'derived') return 'derived';
  if (v === 'scheduled') return 'scheduled';
  return undefined;
}

function pickTimePoint(
  stop: RawRouteStop,
  kind: 'arrival' | 'departure'
): TimePoint | undefined {
  const actual = kind === 'arrival' ? stop.actualArrival : stop.actualDeparture;
  const predicted =
    kind === 'arrival'
      ? (stop.predictedArrival ?? stop.estimatedArrival ?? stop.expectedArrival)
      : (stop.predictedDeparture ?? stop.estimatedDeparture ?? stop.expectedDeparture);
  const scheduled = kind === 'arrival' ? stop.scheduledArrival : stop.scheduledDeparture;
  const stopProv = mapRawProvenance(stop.provenance);

  if (actual) {
    const provenance: Provenance =
      stopProv === 'predicted' || stopProv === 'derived' ? stopProv : 'observed';
    return { at: toIstIso(actual), provenance };
  }
  if (predicted) {
    return { at: toIstIso(predicted), provenance: 'predicted' };
  }
  if (scheduled) {
    return { at: toIstIso(scheduled), provenance: 'scheduled' };
  }
  return undefined;
}

function normaliseStop(stop: RawRouteStop): StationCall {
  const statusLower = (stop.status ?? '').toLowerCase();
  const cancelled = Boolean(stop.cancelled || statusLower.includes('cancel'));
  const terminated = Boolean(stop.terminated || statusLower.includes('terminat'));

  const dayOffset =
    typeof stop.arrivalDay === 'number'
      ? stop.arrivalDay - 1
      : typeof stop.departureDay === 'number'
        ? stop.departureDay - 1
        : undefined;

  const reportedArrivalDelayMinutes =
    typeof stop.delayArrival === 'number' ? stop.delayArrival : undefined;
  const reportedDepartureDelayMinutes =
    typeof stop.delayDeparture === 'number' ? stop.delayDeparture : undefined;
  const reportedDelayMinutes = reportedArrivalDelayMinutes ?? reportedDepartureDelayMinutes;

  return {
    stationCode: stop.stationCode.trim().toUpperCase(),
    stationName: stop.stationName?.trim() || undefined,
    dayOffset,
    scheduledArrival: stop.scheduledArrival ? toIstIso(stop.scheduledArrival) : undefined,
    scheduledDeparture: stop.scheduledDeparture ? toIstIso(stop.scheduledDeparture) : undefined,
    arrival: pickTimePoint(stop, 'arrival'),
    departure: pickTimePoint(stop, 'departure'),
    platform: stop.platform?.trim() || undefined,
    scheduledPlatform: stop.scheduledPlatform?.trim() || undefined,
    reportedArrivalDelayMinutes,
    reportedDepartureDelayMinutes,
    reportedDelayMinutes,
    cancelled: cancelled || undefined,
    terminated: terminated || undefined,
  };
}

/**
 * Converts a raw RailRadar live response into Fog Mode's internal `TrainSnapshot`.
 * Enforces Zod validation at the system boundary so the engine never sees raw JSON.
 */
export function normaliseRailRadarResponse(
  raw: unknown,
  options: NormaliseOptions = {}
): TrainSnapshot {
  const parsed = RailRadarLiveResponseSchema.parse(raw);
  if (!parsed.success) {
    throw new Error('RailRadar response reported success=false');
  }

  const fetchedAt = toIstIso(options.fetchedAt ?? new Date().toISOString());
  // Never fall back to fetchedAt: missing/invalid source freshness must stay explicitly unknown.
  let sourceUpdatedAt: string | undefined;
  if (parsed.data.lastUpdatedAt) {
    const updatedMs = Date.parse(parsed.data.lastUpdatedAt);
    if (!Number.isNaN(updatedMs)) {
      sourceUpdatedAt = toIstIso(parsed.data.lastUpdatedAt);
    }
  }

  const trainStatusLower = (parsed.data.status ?? '').toLowerCase();
  const trainCancelled = trainStatusLower.includes('cancel');

  const calls = parsed.data.route
    .filter((stop) => stop.isHalt !== false)
    .map((stop) => {
      const call = normaliseStop(stop);
      if (trainCancelled) {
        call.cancelled = true;
      }
      return call;
    });

  return {
    trainNumber: parsed.data.trainNumber.trim(),
    trainName: parsed.data.trainName?.trim() || undefined,
    startDate: parsed.data.startDate.trim(),
    calls,
    sourceUpdatedAt,
    fetchedAt,
    label: options.label ?? 'LIVE',
    source: options.source ?? 'railradar',
  };
}
