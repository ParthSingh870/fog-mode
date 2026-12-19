import { z } from 'zod';
import {
  addDaysYmdUtc,
  formatIstIsoFromMs,
  parseStrictIso,
} from '../../shared/engine';
import { ENGINE_CONFIG } from '../../shared/engine/config';
import type { AlternativeCandidate, Provenance } from '../../shared/types';
import { toIstIso } from './normaliser';

const STATION_CODE_RE = /^[A-Z0-9]{2,10}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const SAFE_TRAIN_RE = /^[A-Za-z0-9]{3,10}$/;
const MS_PER_MINUTE = 60_000;

export class TrainsBetweenEnvelopeError extends Error {
  constructor(
    message: string,
    public readonly reasonCode: string = 'INVALID_PROVIDER_DATA'
  ) {
    super(message);
    this.name = 'TrainsBetweenEnvelopeError';
  }
}

const RawStationSideSchema = z
  .object({
    code: z.string().trim().min(1),
    name: z.string().trim().nullable().optional(),
    city: z.string().trim().nullable().optional(),
    departure: z.string().trim().nullable().optional(),
    arrival: z.string().trim().nullable().optional(),
    day: z.number().int().nullable().optional(),
    sequence: z.number().int().nullable().optional(),
  })
  .passthrough();

const RawLiveStatusSchema = z
  .object({
    type: z.string().trim().min(1),
    startDate: z.string().trim().nullable().optional(),
    departedAt: z.string().trim().nullable().optional(),
    delayMinutes: z.number().nullable().optional(),
    expectedDepartureTime: z.string().trim().nullable().optional(),
    expectedArrivalTime: z.string().trim().nullable().optional(),
    platform: z.string().trim().nullable().optional(),
    cancelled: z.boolean().nullable().optional(),
    terminated: z.boolean().nullable().optional(),
  })
  .passthrough();

const RawTrainBetweenRowSchema = z
  .object({
    train: z
      .object({
        number: z.string().trim().min(1),
        name: z.string().trim().nullable().optional(),
        type: z.string().trim().nullable().optional(),
      })
      .passthrough(),
    from: RawStationSideSchema,
    to: RawStationSideSchema,
    live: RawLiveStatusSchema.nullable().optional(),
  })
  .passthrough();

export const TrainsBetweenResponseEnvelopeSchema = z
  .object({
    success: z.boolean(),
    data: z
      .object({
        from: z.unknown().optional(),
        to: z.unknown().optional(),
        trains: z.array(z.unknown()),
      })
      .passthrough(),
  })
  .passthrough();

export interface TrainsBetweenNormaliseStats {
  rawTrainCount: number;
  emittedCount: number;
  liveTypeCounts: Record<string, number>;
  notRunningCount: number;
  unknownStatusCount: number;
  timingUnavailableCount: number;
  departedCount: number;
  cancelledCount: number;
  invalidRowCount: number;
}

export interface TrainsBetweenNormaliseResult {
  candidates: AlternativeCandidate[];
  stats: TrainsBetweenNormaliseStats;
}

function validateStrictCalendarYmd(ymd: string): boolean {
  if (!YMD_DATE_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function combineIstClock(ymd: string, hhmmRaw: string | null | undefined): string | null {
  if (!hhmmRaw) return null;
  const m = HHMM_RE.exec(hhmmRaw.trim());
  if (!m) return null;
  const sec = m[3] ?? '00';
  const iso = `${ymd}T${m[1]}:${m[2]}:${sec}+05:30`;
  return parseStrictIso(iso) ? iso : null;
}

function extractEnvelopeStationCode(side: unknown): string | undefined {
  if (typeof side === 'string' && side.trim()) {
    return side.trim().toUpperCase();
  }
  if (typeof side === 'object' && side !== null && 'code' in side) {
    const code = (side as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) {
      return code.trim().toUpperCase();
    }
  }
  return undefined;
}

function parseTrustedLiveIso(raw: string | null | undefined): { iso: string; ms: number; istDate: string } | null {
  if (!raw) return null;
  const parsed = parseStrictIso(raw);
  if (!parsed) return null;
  return {
    iso: formatIstIsoFromMs(parsed.ms),
    ms: parsed.ms,
    istDate: parsed.istDate,
  };
}

/**
 * Pure boundary normalizer converting RailRadar `/v1/trains/between` payloads into
 * fog-mode `AlternativeCandidate[]`. Never passes raw provider payloads to `rankAlternatives()`.
 */
export function normaliseTrainsBetweenResponse(
  rawPayload: unknown,
  req: {
    fromStation: string;
    toStation: string;
    boardingDate: string; // IST calendar date at fromStation
    nowIso: string;
  }
): TrainsBetweenNormaliseResult {
  const fromStation = req.fromStation.trim().toUpperCase();
  const toStation = req.toStation.trim().toUpperCase();
  const boardingDate = req.boardingDate.trim();
  const parsedNow = parseStrictIso(toIstIso(req.nowIso));

  if (!STATION_CODE_RE.test(fromStation) || !STATION_CODE_RE.test(toStation)) {
    throw new TrainsBetweenEnvelopeError('Invalid station code for trains-between normalization.');
  }
  if (!validateStrictCalendarYmd(boardingDate)) {
    throw new TrainsBetweenEnvelopeError('Invalid calendar boardingDate for normalization.');
  }
  if (!parsedNow) {
    throw new TrainsBetweenEnvelopeError('Invalid evaluation clock for normalization.');
  }

  const envParse = TrainsBetweenResponseEnvelopeSchema.safeParse(rawPayload);
  if (!envParse.success || envParse.data.success !== true) {
    throw new TrainsBetweenEnvelopeError('Trains-between response envelope failed validation.');
  }

  const envFrom = extractEnvelopeStationCode(envParse.data.data.from);
  const envTo = extractEnvelopeStationCode(envParse.data.data.to);
  if ((envFrom && envFrom !== fromStation) || (envTo && envTo !== toStation)) {
    throw new TrainsBetweenEnvelopeError('Trains-between response route mismatched requested stations.');
  }

  const rows = envParse.data.data.trains;
  const nowMs = parsedNow.ms;
  const skewMs = ENGINE_CONFIG.maxFutureClockSkewMinutes * MS_PER_MINUTE;

  const stats: TrainsBetweenNormaliseStats = {
    rawTrainCount: rows.length,
    emittedCount: 0,
    liveTypeCounts: {},
    notRunningCount: 0,
    unknownStatusCount: 0,
    timingUnavailableCount: 0,
    departedCount: 0,
    cancelledCount: 0,
    invalidRowCount: 0,
  };

  const candidates: AlternativeCandidate[] = [];

  for (const rawRow of rows) {
    const rowParse = RawTrainBetweenRowSchema.safeParse(rawRow);
    if (!rowParse.success) {
      stats.invalidRowCount += 1;
      continue;
    }
    const row = rowParse.data;
    const trainNumber = row.train.number.trim().toUpperCase();
    const rowFrom = row.from.code.trim().toUpperCase();
    const rowTo = row.to.code.trim().toUpperCase();

    if (
      !SAFE_TRAIN_RE.test(trainNumber) ||
      rowFrom !== fromStation ||
      rowTo !== toStation
    ) {
      stats.invalidRowCount += 1;
      continue;
    }

    const fromDay = row.from.day;
    const toDay = row.to.day;
    const fromSeq = row.from.sequence;
    const toSeq = row.to.sequence;
    if (
      typeof fromDay !== 'number' ||
      typeof toDay !== 'number' ||
      fromDay < 1 ||
      fromDay > 10 ||
      toDay < fromDay ||
      toDay > 15 ||
      typeof fromSeq !== 'number' ||
      typeof toSeq !== 'number' ||
      fromSeq >= toSeq
    ) {
      stats.invalidRowCount += 1;
      continue;
    }

    const scheduledDepIso = combineIstClock(boardingDate, row.from.departure);
    if (!scheduledDepIso) {
      stats.invalidRowCount += 1;
      continue;
    }
    const scheduledDepMs = parseStrictIso(scheduledDepIso)!.ms;

    const destinationDayOffset = toDay - fromDay;
    const expectedDestYmd = addDaysYmdUtc(boardingDate, destinationDayOffset);
    const scheduledArrIso = combineIstClock(expectedDestYmd, row.to.arrival);
    if (row.to.arrival && !scheduledArrIso) {
      stats.invalidRowCount += 1;
      continue;
    }
    const scheduledArrMs = scheduledArrIso ? parseStrictIso(scheduledArrIso)!.ms : undefined;
    if (scheduledArrMs !== undefined && scheduledArrMs <= scheduledDepMs) {
      stats.invalidRowCount += 1;
      continue;
    }

    // Live block validation & status classification
    const live = row.live;
    if (!live || !live.type) {
      stats.liveTypeCounts['missing'] = (stats.liveTypeCounts['missing'] ?? 0) + 1;
      stats.unknownStatusCount += 1;
      continue;
    }

    const liveType = live.type.trim().toLowerCase();
    stats.liveTypeCounts[liveType] = (stats.liveTypeCounts[liveType] ?? 0) + 1;

    if (live.startDate) {
      const cleanStart = live.startDate.trim();
      const earliestReasonableStart = addDaysYmdUtc(boardingDate, -10);
      if (
        !validateStrictCalendarYmd(cleanStart) ||
        cleanStart > boardingDate ||
        cleanStart < earliestReasonableStart
      ) {
        stats.invalidRowCount += 1;
        continue;
      }
    }

    // Handle non-running conservatively (omit cleanly without labeling officially cancelled)
    if (liveType === 'not-running') {
      stats.notRunningCount += 1;
      continue;
    }

    const isExplicitCancelled =
      Boolean(live.cancelled) ||
      Boolean(live.terminated) ||
      liveType === 'cancelled' ||
      liveType === 'terminated';

    const parsedDepartedAt = parseTrustedLiveIso(live.departedAt);
    const parsedExpDep = parseTrustedLiveIso(live.expectedDepartureTime);
    const parsedExpArr = parseTrustedLiveIso(live.expectedArrivalTime);

    // Reject impossible future observed departedAt timestamps
    if (parsedDepartedAt && parsedDepartedAt.ms > nowMs + skewMs) {
      stats.invalidRowCount += 1;
      continue;
    }

    const trainName = row.train.name?.trim() || undefined;

    if (isExplicitCancelled) {
      stats.cancelledCount += 1;
      candidates.push({
        trainNumber,
        ...(trainName ? { trainName } : {}),
        departureAt: parsedExpDep?.iso ?? scheduledDepIso,
        departureProvenance: parsedExpDep ? 'predicted' : 'scheduled',
        fromStation,
        toStation,
        boardingDate: parsedExpDep?.istDate ?? boardingDate,
        dataLabel: 'LIVE',
        cancelled: true,
      });
      continue;
    }

    if (liveType === 'departed' || parsedDepartedAt !== null) {
      stats.departedCount += 1;
      const depIso = parsedDepartedAt?.iso ?? scheduledDepIso;
      const depDate = parsedDepartedAt?.istDate ?? boardingDate;
      const depMs = parsedDepartedAt?.ms ?? scheduledDepMs;
      candidates.push({
        trainNumber,
        ...(trainName ? { trainName } : {}),
        departureAt: depIso,
        departureProvenance: parsedDepartedAt ? 'observed' : 'scheduled',
        ...(scheduledArrIso && scheduledArrMs !== undefined && scheduledArrMs > depMs
          ? { arrivalAtDestination: scheduledArrIso, arrivalProvenance: 'scheduled' as Provenance }
          : {}),
        fromStation,
        toStation,
        boardingDate: depDate,
        dataLabel: 'LIVE',
        departed: true,
      });
      continue;
    }

    if (liveType === 'at-station') {
      let chosenDepIso: string;
      let chosenProv: Provenance;
      let chosenDepMs: number;
      let chosenBoardDate: string;

      if (parsedExpDep) {
        if (parsedExpDep.ms <= nowMs) {
          // Already overdue predicted departure -> do not present as reliably upcoming
          stats.timingUnavailableCount += 1;
          continue;
        }
        chosenDepIso = parsedExpDep.iso;
        chosenProv = 'predicted';
        chosenDepMs = parsedExpDep.ms;
        chosenBoardDate = parsedExpDep.istDate;
      } else if (scheduledDepMs > nowMs) {
        chosenDepIso = scheduledDepIso;
        chosenProv = 'scheduled';
        chosenDepMs = scheduledDepMs;
        chosenBoardDate = boardingDate;
      } else {
        stats.timingUnavailableCount += 1;
        continue;
      }

      const validArr =
        scheduledArrIso && scheduledArrMs !== undefined && scheduledArrMs > chosenDepMs;
      candidates.push({
        trainNumber,
        ...(trainName ? { trainName } : {}),
        departureAt: chosenDepIso,
        departureProvenance: chosenProv,
        ...(validArr
          ? { arrivalAtDestination: scheduledArrIso, arrivalProvenance: 'scheduled' as Provenance }
          : {}),
        fromStation,
        toStation,
        boardingDate: chosenBoardDate,
        dataLabel: 'LIVE',
      });
      continue;
    }

    if (liveType === 'upcoming') {
      // NEVER use expectedArrivalTime directly as departureAt!
      let chosenDepIso: string;
      let chosenProv: Provenance;
      let chosenDepMs: number;
      let chosenBoardDate: string;

      if (parsedExpDep) {
        if (parsedExpDep.ms <= nowMs) {
          stats.timingUnavailableCount += 1;
          continue;
        }
        chosenDepIso = parsedExpDep.iso;
        chosenProv = 'predicted';
        chosenDepMs = parsedExpDep.ms;
        chosenBoardDate = parsedExpDep.istDate;
      } else {
        // Conservative lower-bound schedule-only departure when reliable & internally consistent
        if (parsedExpArr && parsedExpArr.ms > scheduledDepMs) {
          // Incoming delay already exceeds scheduled departure and no expectedDepartureTime was given
          stats.timingUnavailableCount += 1;
          continue;
        }
        if (scheduledDepMs <= nowMs) {
          stats.timingUnavailableCount += 1;
          continue;
        }
        chosenDepIso = scheduledDepIso;
        chosenProv = 'scheduled';
        chosenDepMs = scheduledDepMs;
        chosenBoardDate = boardingDate;
      }

      const validArr =
        scheduledArrIso && scheduledArrMs !== undefined && scheduledArrMs > chosenDepMs;
      candidates.push({
        trainNumber,
        ...(trainName ? { trainName } : {}),
        departureAt: chosenDepIso,
        departureProvenance: chosenProv,
        ...(validArr
          ? { arrivalAtDestination: scheduledArrIso, arrivalProvenance: 'scheduled' as Provenance }
          : {}),
        fromStation,
        toStation,
        boardingDate: chosenBoardDate,
        dataLabel: 'LIVE',
      });
      continue;
    }

    // Any unrecognized live status is treated conservatively as unknown/unverified
    stats.unknownStatusCount += 1;
  }

  stats.emittedCount = candidates.length;

  // Distinguish completely unreadable/malformed upstream payloads from valid partial/not-running ones
  if (rows.length > 0 && stats.invalidRowCount === rows.length) {
    throw new TrainsBetweenEnvelopeError(
      'All trains-between rows failed validation.',
      'INVALID_PROVIDER_DATA'
    );
  }

  return { candidates, stats };
}
