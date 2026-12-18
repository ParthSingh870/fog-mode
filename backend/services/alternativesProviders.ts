import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  addDaysYmdUtc,
  formatIstIsoFromMs,
  parseStrictIso,
} from '../../shared/engine';
import type {
  AlternativeCandidate,
  BudgetRepo,
  DataLabel,
  ProofCampaignRepo,
  Provenance,
  StationCall,
  TrainSnapshot,
} from '../../shared/types';
import { LiveAlternativesProvider } from './liveAlternativesProvider';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';
import {
  DEFAULT_B4_MIN_REQUEST_INTERVAL_MS,
  isProofModeExplicitlyRequested,
} from './proofCampaign';
import { isValidNonPlaceholderApiKey } from './providerFactory';

export interface AlternativesFetchRequest {
  fromStation: string;
  toStation: string;
  boardingDate: string; // YYYY-MM-DD (IST)
  nowIso: string;
}

export interface AlternativesFetchResult {
  candidates: AlternativeCandidate[];
  fetchedAt: string;
  upstreamRequests: number;
  rawTrainCount?: number;
  notRunningCount?: number;
  timingUnavailableCount?: number;
  unknownStatusCount?: number;
  quotaHeaders?: {
    remainingMonth?: string;
    remainingMinute?: string;
  };
}

export interface AlternativesProvider {
  readonly label: DataLabel;
  fetchCandidates(req: AlternativesFetchRequest): Promise<AlternativesFetchResult>;
}

export class AlternativesBudgetProtectedError extends Error {
  public readonly reasonCode = 'BUDGET_PROTECTED';

  constructor(message = 'API budget reserve floor reached; alternatives lookup blocked') {
    super(message);
    this.name = 'AlternativesBudgetProtectedError';
  }
}

export class AlternativesUpstreamError extends Error {
  constructor(
    message: string,
    public readonly retryable = false,
    public readonly reasonCode = 'UPSTREAM_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'AlternativesUpstreamError';
  }
}

const STATION_CODE_RE = /^[A-Z0-9]{2,10}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_TRAIN_RE = /^[A-Za-z0-9]{3,10}$/;
const MS_PER_MINUTE = 60_000;

function validateStationCode(raw: string, fieldName: string): string {
  const norm = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!STATION_CODE_RE.test(norm)) {
    throw new AlternativesUpstreamError(
      `Invalid ${fieldName} station code for alternatives lookup.`,
      false,
      'INVALID_STATION_CODE'
    );
  }
  return norm;
}

function validateBoardingDate(raw: string): string {
  const norm = typeof raw === 'string' ? raw.trim() : '';
  if (!YMD_DATE_RE.test(norm)) {
    throw new AlternativesUpstreamError(
      'Invalid boarding date for alternatives lookup.',
      false,
      'INVALID_BOARDING_DATE'
    );
  }
  const [y, m, d] = norm.split('-').map(Number) as [number, number, number];
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw new AlternativesUpstreamError(
      'Calendar-invalid boarding date for alternatives lookup.',
      false,
      'INVALID_BOARDING_DATE'
    );
  }
  return norm;
}

function istClockIso(ymd: string, hhmm: string): string {
  return `${ymd}T${hhmm}:00+05:30`;
}

/**
 * Deterministic SIMULATED alternatives provider (PNBE -> NDLS only, 0 upstream requests).
 * Uses fake 99301..99308 train numbers prefixed with "SIM".
 * When `anchorBaseIso` is provided (dev:stack per-journey), anchors departures once to that
 * creation timestamp so morning/afternoon/midnight launches remain coherent without sliding on reads.
 */
export class SimulatedAlternativesProvider implements AlternativesProvider {
  public readonly label: DataLabel = 'SIMULATED';

  constructor(private readonly options: { anchorBaseIso?: string } = {}) {}

  async fetchCandidates(req: AlternativesFetchRequest): Promise<AlternativesFetchResult> {
    const fromStation = validateStationCode(req.fromStation, 'fromStation');
    const toStation = validateStationCode(req.toStation, 'toStation');
    const boardingDate = validateBoardingDate(req.boardingDate);
    const parsedNow = parseStrictIso(req.nowIso);
    if (!parsedNow) {
      throw new AlternativesUpstreamError('Invalid evaluation clock.', false, 'INVALID_NOW_ISO');
    }

    if (fromStation !== 'PNBE' || toStation !== 'NDLS') {
      throw new AlternativesUpstreamError(
        `Simulated alternatives are only available for PNBE -> NDLS (requested ${fromStation} -> ${toStation}).`,
        false,
        'UNSUPPORTED_SIMULATED_ROUTE'
      );
    }

    const fetchedAt = toIstIso(req.nowIso);
    const nowMs = parsedNow.ms;

    if (this.options.anchorBaseIso) {
      const baseParsed = parseStrictIso(this.options.anchorBaseIso);
      if (!baseParsed) {
        throw new AlternativesUpstreamError('Invalid anchor base clock.', false, 'INVALID_ANCHOR_BASE');
      }
      const baseMs = baseParsed.ms;
      const atOffset = (offsetMin: number): { iso: string; ymd: string } => {
        const ms = baseMs + offsetMin * MS_PER_MINUTE;
        const iso = formatIstIsoFromMs(ms);
        const ymd = parseStrictIso(iso)!.istDate;
        return { iso, ymd };
      };

      const t99301Dep = atOffset(155);
      const t99301Arr = atOffset(605);
      const t99302Dep = atOffset(180);
      const t99302Arr = atOffset(645);
      const t99303Dep = atOffset(235);
      const t99303Arr = atOffset(685);
      const t99304Dep = atOffset(350);
      const t99304Arr = atOffset(795);
      const t99305Dep = atOffset(525);
      const t99305Arr = atOffset(990);
      const t99306Dep = atOffset(165);
      const t99307Dep = atOffset(5);
      const t99308Dep = atOffset(635);
      const t99308Arr = atOffset(1095);

      return {
        fetchedAt,
        upstreamRequests: 0,
        candidates: [
          {
            trainNumber: '99301',
            trainName: 'SIM Rajdhani Backup',
            departureAt: t99301Dep.iso,
            departureProvenance: 'predicted',
            arrivalAtDestination: t99301Arr.iso,
            arrivalProvenance: 'predicted',
            fromStation,
            toStation,
            boardingDate: t99301Dep.ymd,
            dataLabel: 'SIMULATED',
          },
          {
            trainNumber: '99302',
            trainName: 'SIM Shatabdi Link',
            departureAt: t99302Dep.iso,
            departureProvenance: 'scheduled',
            arrivalAtDestination: t99302Arr.iso,
            arrivalProvenance: 'scheduled',
            fromStation,
            toStation,
            boardingDate: t99302Dep.ymd,
            dataLabel: 'SIMULATED',
          },
          {
            trainNumber: '99303',
            trainName: 'SIM Sampoorna Kranti',
            departureAt: t99303Dep.iso,
            departureProvenance: 'predicted',
            arrivalAtDestination: t99303Arr.iso,
            arrivalProvenance: 'predicted',
            fromStation,
            toStation,
            boardingDate: t99303Dep.ymd,
            dataLabel: 'SIMULATED',
          },
          {
            trainNumber: '99304',
            trainName: 'SIM Garib Rath',
            departureAt: t99304Dep.iso,
            departureProvenance: 'derived',
            arrivalAtDestination: t99304Arr.iso,
            arrivalProvenance: 'derived',
            fromStation,
            toStation,
            boardingDate: t99304Dep.ymd,
            dataLabel: 'SIMULATED',
          },
          {
            trainNumber: '99305',
            trainName: 'SIM Tejas Special',
            departureAt: t99305Dep.iso,
            departureProvenance: 'scheduled',
            arrivalAtDestination: t99305Arr.iso,
            arrivalProvenance: 'scheduled',
            fromStation,
            toStation,
            boardingDate: t99305Dep.ymd,
            dataLabel: 'SIMULATED',
          },
          {
            trainNumber: '99306',
            trainName: 'SIM Cancelled Express',
            departureAt: t99306Dep.iso,
            departureProvenance: 'predicted',
            fromStation,
            toStation,
            boardingDate: t99306Dep.ymd,
            dataLabel: 'SIMULATED',
            cancelled: true,
          },
          {
            trainNumber: '99307',
            trainName: 'SIM Early Bird',
            departureAt: t99307Dep.iso,
            departureProvenance: 'observed',
            fromStation,
            toStation,
            boardingDate: t99307Dep.ymd,
            dataLabel: 'SIMULATED',
            departed: Date.parse(t99307Dep.iso) <= nowMs,
          },
          {
            trainNumber: '99308',
            trainName: 'SIM Midnight Express',
            departureAt: t99308Dep.iso,
            departureProvenance: 'scheduled',
            arrivalAtDestination: t99308Arr.iso,
            arrivalProvenance: 'scheduled',
            fromStation,
            toStation,
            boardingDate: t99308Dep.ymd,
            dataLabel: 'SIMULATED',
          },
        ],
      };
    }

    const nextDate = addDaysYmdUtc(boardingDate, 1);
    const dep99307 = istClockIso(boardingDate, '13:50');

    const candidates: AlternativeCandidate[] = [
      {
        trainNumber: '99301',
        trainName: 'SIM Rajdhani Backup',
        departureAt: istClockIso(boardingDate, '16:20'),
        departureProvenance: 'predicted',
        arrivalAtDestination: istClockIso(boardingDate, '23:50'),
        arrivalProvenance: 'predicted',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
      },
      {
        trainNumber: '99302',
        trainName: 'SIM Shatabdi Link',
        departureAt: istClockIso(boardingDate, '16:45'),
        departureProvenance: 'scheduled',
        arrivalAtDestination: istClockIso(nextDate, '00:30'),
        arrivalProvenance: 'scheduled',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
      },
      {
        trainNumber: '99303',
        trainName: 'SIM Sampoorna Kranti',
        departureAt: istClockIso(boardingDate, '17:40'),
        departureProvenance: 'predicted',
        arrivalAtDestination: istClockIso(nextDate, '01:10'),
        arrivalProvenance: 'predicted',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
      },
      {
        trainNumber: '99304',
        trainName: 'SIM Garib Rath',
        departureAt: istClockIso(boardingDate, '19:35'),
        departureProvenance: 'derived',
        arrivalAtDestination: istClockIso(nextDate, '03:00'),
        arrivalProvenance: 'derived',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
      },
      {
        trainNumber: '99305',
        trainName: 'SIM Tejas Special',
        departureAt: istClockIso(boardingDate, '22:30'),
        departureProvenance: 'scheduled',
        arrivalAtDestination: istClockIso(nextDate, '06:15'),
        arrivalProvenance: 'scheduled',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
      },
      {
        trainNumber: '99306',
        trainName: 'SIM Cancelled Express',
        departureAt: istClockIso(boardingDate, '16:30'),
        departureProvenance: 'predicted',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
        cancelled: true,
      },
      {
        trainNumber: '99307',
        trainName: 'SIM Early Bird',
        departureAt: dep99307,
        departureProvenance: 'observed',
        fromStation,
        toStation,
        boardingDate,
        dataLabel: 'SIMULATED',
        departed: Date.parse(dep99307) <= nowMs,
      },
      {
        trainNumber: '99308',
        trainName: 'SIM Midnight Express',
        departureAt: istClockIso(nextDate, '00:20'),
        departureProvenance: 'scheduled',
        arrivalAtDestination: istClockIso(nextDate, '08:00'),
        arrivalProvenance: 'scheduled',
        fromStation,
        toStation,
        boardingDate: nextDate,
        dataLabel: 'SIMULATED',
      },
    ];

    return {
      fetchedAt,
      upstreamRequests: 0,
      candidates,
    };
  }
}

const RecordedManifestSchema = z.object({
  routes: z
    .array(
      z.object({
        from: z.string().trim().min(2).max(10).transform((s) => s.toUpperCase()),
        to: z.string().trim().min(2).max(10).transform((s) => s.toUpperCase()),
        date: z.string().trim().regex(YMD_DATE_RE),
        trains: z.array(
          z.object({
            trainNumber: z.string().trim().regex(SAFE_TRAIN_RE),
            startDate: z.string().trim().regex(YMD_DATE_RE),
          })
        ),
      })
    )
    .default([]),
});

function resolveSafePrivateSamplePath(
  samplesDir: string,
  trainNumber: string,
  startDate: string
): string {
  if (!SAFE_TRAIN_RE.test(trainNumber) || !YMD_DATE_RE.test(startDate)) {
    throw new AlternativesUpstreamError(
      'Invalid recorded alternative train reference.',
      false,
      'INVALID_RECORDED_REFERENCE'
    );
  }
  const baseDir = path.resolve(samplesDir);
  const resolved = path.resolve(baseDir, `${trainNumber}_${startDate}.json`);
  if (!resolved.startsWith(`${baseDir}${path.sep}`)) {
    throw new AlternativesUpstreamError(
      'Invalid recorded sample path traversal blocked.',
      false,
      'INVALID_RECORDED_PATH'
    );
  }
  return resolved;
}

function selectDepartureTimePoint(
  call: StationCall
): { at: string; provenance: Provenance } | null {
  if (call.departure?.at) {
    return { at: call.departure.at, provenance: call.departure.provenance };
  }
  if (call.scheduledDeparture) {
    return { at: call.scheduledDeparture, provenance: 'scheduled' };
  }
  return null;
}

function selectArrivalTimePoint(
  call: StationCall | undefined
): { at: string; provenance: Provenance } | null {
  if (!call) return null;
  if (call.arrival?.at) {
    return { at: call.arrival.at, provenance: call.arrival.provenance };
  }
  if (call.scheduledArrival) {
    return { at: call.scheduledArrival, provenance: 'scheduled' };
  }
  return null;
}

export interface RecordedAlternativesProviderOptions {
  samplesDir?: string;
  manifestPath?: string;
  allowLocalRecordedFallback?: boolean;
  profile?: string;
  loadSnapshot?: (
    trainNumber: string,
    startDate: string,
    nowIso: string
  ) => Promise<TrainSnapshot | null> | TrainSnapshot | null;
}

/**
 * Local RECORDED alternatives provider (0 upstream requests).
 * Reads an optional manifest (`alternatives-recorded.json`) only when explicitly opted in outside `prod`.
 */
export class RecordedAlternativesProvider implements AlternativesProvider {
  public readonly label: DataLabel = 'RECORDED';

  constructor(private readonly options: RecordedAlternativesProviderOptions = {}) {}

  async fetchCandidates(req: AlternativesFetchRequest): Promise<AlternativesFetchResult> {
    const profile = (this.options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo')
      .trim()
      .toLowerCase();
    if (profile === 'prod' || !this.options.allowLocalRecordedFallback) {
      throw new AlternativesUpstreamError(
        'Recorded local alternatives are not enabled in this environment.',
        false,
        'RECORDED_FALLBACK_DISABLED'
      );
    }

    const fromStation = validateStationCode(req.fromStation, 'fromStation');
    const toStation = validateStationCode(req.toStation, 'toStation');
    const boardingDate = validateBoardingDate(req.boardingDate);
    const samplesDir = path.resolve(
      this.options.samplesDir ?? path.resolve(process.cwd(), 'backend/samples/private')
    );
    const manifestPath = path.resolve(
      this.options.manifestPath ?? path.join(samplesDir, 'alternatives-recorded.json')
    );

    if (!manifestPath.startsWith(`${samplesDir}${path.sep}`) && manifestPath !== this.options.manifestPath) {
      throw new AlternativesUpstreamError(
        'Invalid recorded manifest path.',
        false,
        'INVALID_RECORDED_PATH'
      );
    }

    if (!existsSync(manifestPath)) {
      throw new AlternativesUpstreamError(
        'Recorded alternatives manifest is not present.',
        false,
        'RECORDED_MANIFEST_MISSING'
      );
    }

    let manifest;
    try {
      const parsedRaw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
      manifest = RecordedManifestSchema.parse(parsedRaw);
    } catch {
      throw new AlternativesUpstreamError(
        'Recorded alternatives manifest could not be parsed.',
        false,
        'RECORDED_MANIFEST_INVALID'
      );
    }

    const route = manifest.routes.find(
      (r) => r.from === fromStation && r.to === toStation && r.date === boardingDate
    );
    if (!route) {
      throw new AlternativesUpstreamError(
        `No recorded alternatives manifest entry for ${fromStation} -> ${toStation} on ${boardingDate}.`,
        false,
        'RECORDED_ROUTE_NOT_CONFIGURED'
      );
    }

    const fetchedAt = toIstIso(req.nowIso);
    const loadSnap =
      this.options.loadSnapshot ??
      ((trainNumber: string, startDate: string, nowIso: string): TrainSnapshot | null => {
        const sampleFile = resolveSafePrivateSamplePath(samplesDir, trainNumber, startDate);
        if (!existsSync(sampleFile)) return null;
        const raw = JSON.parse(readFileSync(sampleFile, 'utf8')) as unknown;
        return normaliseRailRadarResponse(raw, {
          label: 'RECORDED',
          source: 'recorded',
          fetchedAt: toIstIso(nowIso),
        });
      });

    const candidates: AlternativeCandidate[] = [];
    let rejectedInvalidSamples = 0;

    for (const ref of route.trains) {
      const safePath = resolveSafePrivateSamplePath(samplesDir, ref.trainNumber, ref.startDate);
      void safePath; // Ensures trainNumber/startDate pass path traversal validation even when loadSnap is injected
      let snap: TrainSnapshot | null;
      try {
        snap = await loadSnap(ref.trainNumber, ref.startDate, fetchedAt);
      } catch {
        throw new AlternativesUpstreamError(
          'Failed to load recorded train sample.',
          false,
          'RECORDED_SAMPLE_READ_FAILED'
        );
      }

      if (!snap) {
        throw new AlternativesUpstreamError(
          `Missing recorded snapshot for train ${ref.trainNumber} (${ref.startDate}).`,
          false,
          'RECORDED_SAMPLE_MISSING'
        );
      }

      if (
        snap.label !== 'RECORDED' ||
        snap.trainNumber.trim().toUpperCase() !== ref.trainNumber.toUpperCase() ||
        snap.startDate.trim() !== ref.startDate.trim()
      ) {
        rejectedInvalidSamples += 1;
        continue;
      }

      const fromIdx = snap.calls.findIndex(
        (c) => c.stationCode.trim().toUpperCase() === fromStation
      );
      const toIdx = snap.calls.findIndex(
        (c) => c.stationCode.trim().toUpperCase() === toStation
      );
      if (fromIdx < 0 || toIdx <= fromIdx) {
        rejectedInvalidSamples += 1;
        continue;
      }

      const fromCall = snap.calls[fromIdx]!;
      const toCall = snap.calls[toIdx]!;
      const depPoint = selectDepartureTimePoint(fromCall);
      if (!depPoint) {
        rejectedInvalidSamples += 1;
        continue;
      }

      const parsedDep = parseStrictIso(depPoint.at);
      if (!parsedDep) {
        rejectedInvalidSamples += 1;
        continue;
      }

      // Segment cancellation / termination check:
      // - cancellation at interchange (`fromCall.cancelled`) or destination (`toCall.cancelled`)
      // - termination at interchange (`fromCall.terminated`) or any intermediate halt before `toIdx`
      // - legitimate termination AT `toCall` (`toCall.terminated` when `!toCall.cancelled`) is permitted
      const terminatedBeforeDestination = snap.calls
        .slice(fromIdx, toIdx)
        .some((c) => Boolean(c.terminated));
      const isSegmentCancelled = Boolean(
        fromCall.cancelled || toCall.cancelled || terminatedBeforeDestination
      );

      const arrPoint = selectArrivalTimePoint(toCall);
      candidates.push({
        trainNumber: snap.trainNumber.trim(),
        ...(snap.trainName ? { trainName: snap.trainName } : {}),
        departureAt: depPoint.at,
        departureProvenance: depPoint.provenance,
        ...(arrPoint ? { arrivalAtDestination: arrPoint.at, arrivalProvenance: arrPoint.provenance } : {}),
        fromStation,
        toStation,
        boardingDate: parsedDep.istDate,
        dataLabel: 'RECORDED',
        ...(isSegmentCancelled ? { cancelled: true } : {}),
      });
    }

    if (candidates.length === 0 && rejectedInvalidSamples > 0) {
      throw new AlternativesUpstreamError(
        'Recorded alternatives samples failed snapshot identity or route validation.',
        false,
        'RECORDED_SAMPLE_INVALID'
      );
    }

    return {
      fetchedAt,
      upstreamRequests: 0,
      candidates,
    };
  }
}

export function createDefaultAlternativesProviders(options: {
  profile?: string;
  allowLocalRecordedFallback?: boolean;
  privateSamplesDir?: string;
  simulatedAnchorBaseIso?: string;
  enableLiveRailRadar?: boolean;
  apiKey?: string;
  budgetRepo?: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  minRequestIntervalMs?: number;
  budgetLimit?: number;
  reserveFloor?: number;
  resetDayOfMonth?: number;
  fetchImpl?: typeof fetch;
} = {}): Partial<Record<DataLabel, AlternativesProvider>> {
  const profile = (options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo')
    .trim()
    .toLowerCase();
  const providers: Partial<Record<DataLabel, AlternativesProvider>> = {};

  const liveEnabled =
    options.enableLiveRailRadar ??
    process.env.FOGMODE_ENABLE_LIVE_RAILRADAR === 'true';
  const apiKey = (options.apiKey ?? process.env.RAILRADAR_API_KEY ?? '').trim();
  const inProofMode = Boolean(
    options.requireProofCampaign ||
      options.proofRunId ||
      isProofModeExplicitlyRequested() ||
      options.proofCampaignRepo
  );

  if (liveEnabled && isValidNonPlaceholderApiKey(apiKey) && options.budgetRepo) {
    providers.LIVE = new LiveAlternativesProvider({
      apiKey,
      enableLiveRailRadar: true,
      budgetRepo: options.budgetRepo,
      proofCampaignRepo: options.proofCampaignRepo,
      proofRunId: options.proofRunId,
      requireProofCampaign: options.requireProofCampaign,
      proofMetadataPath: options.proofMetadataPath,
      requireProofMetadataFile: options.requireProofMetadataFile,
      minRequestIntervalMs:
        options.minRequestIntervalMs ?? (inProofMode ? DEFAULT_B4_MIN_REQUEST_INTERVAL_MS : 0),
      budgetLimit: options.budgetLimit,
      reserveFloor: options.reserveFloor,
      resetDayOfMonth: options.resetDayOfMonth,
      fetchImpl: options.fetchImpl,
    });
  }

  if (profile === 'prod') {
    return providers;
  }

  providers.SIMULATED = new SimulatedAlternativesProvider({
    anchorBaseIso: options.simulatedAnchorBaseIso,
  });

  if (options.allowLocalRecordedFallback) {
    providers.RECORDED = new RecordedAlternativesProvider({
      samplesDir: options.privateSamplesDir,
      allowLocalRecordedFallback: true,
      profile,
    });
  }

  return providers;
}
