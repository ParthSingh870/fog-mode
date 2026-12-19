import type {
  AlternativeCandidate,
  AlternativeReasonCode,
  AlternativesBasis,
  AlternativesBasisWarning,
  AlternativesCounts,
  DataLabel,
  Provenance,
  RankedAlternative,
  TimePoint,
} from '../types';
import { ALTERNATIVES_CONFIG, SEAT_DISCLAIMER } from './alternativesConfig';
import { ENGINE_CONFIG } from './config';

export interface RankAlternativesInput {
  candidates: readonly AlternativeCandidate[];
  nowIso: string;
  etaA?: TimePoint;
  requiredTransferMinutes: number;
  fromStation: string;
  toStation: string;
  excludeTrainNumbers: readonly string[];
  dataLabel: DataLabel;
  retrospective?: boolean;
}

export interface RankAlternativesResult {
  basis: AlternativesBasis;
  alternatives: RankedAlternative[];
  counts: AlternativesCounts;
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const VALID_PROVENANCE: ReadonlySet<string> = new Set([
  'observed',
  'predicted',
  'derived',
  'scheduled',
]);

interface ParsedIso {
  ms: number;
  istDate: string;
  istHm: string;
}

const ISO_WITH_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;

function round2(n: number): number {
  const v = Math.round(n * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

function clamp(min: number, max: number, value: number): number {
  return Math.max(min, Math.min(max, value));
}

export function formatIstIsoFromMs(ms: number): string {
  const ist = new Date(ms + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}` +
    `T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}+05:30`
  );
}

export function addDaysYmdUtc(ymd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) throw new RangeError(`Invalid YYYY-MM-DD date: "${ymd}"`);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function parseStrictIso(raw: string | undefined): ParsedIso | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = ISO_WITH_TZ_RE.exec(trimmed);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracStr = m[7] ?? '';
  const tz = m[8]!;

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;

  const utcWallCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcWallCheck.getUTCFullYear() !== year ||
    utcWallCheck.getUTCMonth() !== month - 1 ||
    utcWallCheck.getUTCDate() !== day ||
    utcWallCheck.getUTCHours() !== hour ||
    utcWallCheck.getUTCMinutes() !== minute ||
    utcWallCheck.getUTCSeconds() !== second
  ) {
    return null;
  }

  let offsetMinutes = 0;
  if (tz !== 'Z') {
    const sign = m[9] === '-' ? -1 : 1;
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 14 || om > 59 || (oh === 14 && om > 0)) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }

  const subSecondMs = fracStr ? Math.round(Number(`0.${fracStr}`) * 1000) : 0;
  const ms = utcWallCheck.getTime() + subSecondMs - offsetMinutes * MS_PER_MINUTE;

  const ist = new Date(ms + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  const istDate = `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
  const istHm = `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`;
  return { ms, istDate, istHm };
}

function provenanceReason(prov: Provenance): AlternativeReasonCode {
  switch (prov) {
    case 'observed':
      return 'DEPARTURE_OBSERVED';
    case 'predicted':
      return 'DEPARTURE_PREDICTED';
    case 'derived':
      return 'DEPARTURE_DERIVED';
    case 'scheduled':
      return 'DEPARTURE_SCHEDULE_ONLY';
  }
}

const IST_MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatIstDayMonth(ymd: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const mon = IST_MONTH_NAMES[Number(m[1]) - 1] ?? m[1];
  return `${Number(m[2])} ${mon}`;
}

function provenanceLabelEn(prov: Provenance): string {
  switch (prov) {
    case 'observed':
      return 'observed departure';
    case 'predicted':
      return 'predicted departure';
    case 'derived':
      return 'estimated departure';
    case 'scheduled':
      return 'schedule-only (no live tracking; margin not guaranteed)';
  }
}

function provenanceLabelHinglish(prov: Provenance): string {
  switch (prov) {
    case 'observed':
      return 'actual departure';
    case 'predicted':
      return 'expected departure';
    case 'derived':
      return 'lagbhag departure';
    case 'scheduled':
      return 'sirf scheduled (live tracking nahi hai; actual status ya seat ki guarantee nahi)';
  }
}

function buildOptionExplanation(params: {
  trainNumber: string;
  istHm: string;
  istDate: string;
  nowIstDate: string;
  provenance: Provenance;
  rawMargin: number;
  rawBuffer: number;
  rawPessimistic: number;
  requiredTransferMinutes: number;
  fromStation: string;
  retrospective: boolean;
}): { en: string; hinglish: string } {
  const wholeMargin = Math.round(params.rawMargin);
  const wholeBuffer = Math.round(params.rawBuffer);
  const req = Math.round(params.requiredTransferMinutes);
  const crossDay = params.istDate !== params.nowIstDate;
  const dateTag = crossDay ? ` on ${formatIstDayMonth(params.istDate)}` : '';
  const dateTagHi = crossDay ? ` (${formatIstDayMonth(params.istDate)} ko)` : '';
  const retroTagEn = params.retrospective ? ' [Historical replay]' : '';
  const retroTagHi = params.retrospective ? ' [Purana recorded data]' : '';

  if (params.rawPessimistic < 0) {
    return {
      en: `Train ${params.trainNumber} departs ${params.fromStation} at ${params.istHm} IST${dateTag} (${provenanceLabelEn(params.provenance)}). Raw margin is ${wholeMargin} min after your ${req} min transfer, which does not cover the ${wholeBuffer} min uncertainty buffer.${retroTagEn}`,
      hinglish: `Train ${params.trainNumber} ${params.fromStation} se ${params.istHm} IST${dateTagHi} par niklegi (${provenanceLabelHinglish(params.provenance)}). ${req} min transfer ke baad ${wholeMargin} min raw margin hai, lekin ${wholeBuffer} min uncertainty buffer cover nahi ho raha hai.${retroTagHi}`,
    };
  }

  return {
    en: `Train ${params.trainNumber} departs ${params.fromStation} at ${params.istHm} IST${dateTag} (${provenanceLabelEn(params.provenance)}), giving about ${wholeMargin} min margin after your ${req} min transfer.${retroTagEn}`,
    hinglish: `Train ${params.trainNumber} ${params.fromStation} se ${params.istHm} IST${dateTagHi} par niklegi (${provenanceLabelHinglish(params.provenance)}), jisse ${req} min transfer ke baad lagbhag ${wholeMargin} min margin milta hai.${retroTagHi}`,
  };
}

interface ValidatedRunRecord {
  cand: AlternativeCandidate;
  trainNumber: string;
  trainNumberUpper: string;
  parsedDep: ParsedIso;
  parsedArr: ParsedIso | null;
}

const PROVENANCE_BEST_ORDER: Record<Provenance, number> = {
  observed: 0,
  predicted: 1,
  derived: 2,
  scheduled: 3,
};

interface InternalRankedCandidate {
  option: RankedAlternative;
  tierRank: number;
  arrivalMsOrInf: number;
  departureMs: number;
  trainNumber: string;
}

const TIER_SORT_ORDER: Record<'SAFE' | 'WATCH' | 'AT_RISK', number> = {
  SAFE: 0,
  WATCH: 1,
  AT_RISK: 2,
};

/**
 * Pure, deterministic alternatives ranking engine (no I/O, no Date.now(), browser-safe).
 */
export function rankAlternatives(input: RankAlternativesInput): RankAlternativesResult {
  if (
    typeof input.requiredTransferMinutes !== 'number' ||
    !Number.isFinite(input.requiredTransferMinutes) ||
    input.requiredTransferMinutes < ENGINE_CONFIG.minTransferMinutes ||
    input.requiredTransferMinutes > ENGINE_CONFIG.maxTransferMinutes
  ) {
    throw new RangeError(
      `requiredTransferMinutes must be finite between ${ENGINE_CONFIG.minTransferMinutes} and ${ENGINE_CONFIG.maxTransferMinutes}`
    );
  }

  const parsedNow = parseStrictIso(input.nowIso);
  if (!parsedNow) {
    throw new RangeError(`Invalid nowIso timestamp: "${input.nowIso}"`);
  }

  const nowMs = parsedNow.ms;
  const retrospective = input.retrospective === true;
  const normFrom = input.fromStation.trim().toUpperCase();
  const normTo = input.toStation.trim().toUpperCase();
  const excludeSet = new Set(
    input.excludeTrainNumbers.map((t) => t.trim().toUpperCase()).filter(Boolean)
  );

  // Anchor resolution per specification
  const warnings: AlternativesBasisWarning[] = [];
  let anchor: 'ETA_A' | 'NOW' = 'NOW';
  let anchorAtMs = nowMs;
  let anchorProvenance: Provenance | null = null;
  let rawAnchorBuffer: number = ALTERNATIVES_CONFIG.tierBufferMinutes.derived; // 8 min when ETA unknown/past prediction

  const parsedEtaA = input.etaA ? parseStrictIso(input.etaA.at) : null;
  const etaAProvValid = Boolean(input.etaA && VALID_PROVENANCE.has(input.etaA.provenance));

  if (parsedEtaA && etaAProvValid && input.etaA) {
    const futureObservedInLive =
      !retrospective &&
      input.etaA.provenance === 'observed' &&
      parsedEtaA.ms > nowMs + ALTERNATIVES_CONFIG.maxFutureClockSkewMinutes * MS_PER_MINUTE;

    if (futureObservedInLive) {
      warnings.push('TRAIN_A_ARRIVAL_UNKNOWN');
    } else if (parsedEtaA.ms >= nowMs) {
      anchor = 'ETA_A';
      anchorAtMs = parsedEtaA.ms;
      anchorProvenance = input.etaA.provenance;
      rawAnchorBuffer = ALTERNATIVES_CONFIG.tierBufferMinutes[input.etaA.provenance];
    } else if (input.etaA.provenance === 'observed') {
      anchor = 'NOW';
      anchorAtMs = nowMs;
      anchorProvenance = 'observed';
      rawAnchorBuffer = ALTERNATIVES_CONFIG.tierBufferMinutes.observed;
      warnings.push('TRAIN_A_ALREADY_ARRIVED');
    } else {
      // Past prediction is not proof of arrival: treat as unknown
      warnings.push('TRAIN_A_ARRIVAL_UNKNOWN');
    }
  } else {
    warnings.push('TRAIN_A_ARRIVAL_UNKNOWN');
  }

  const anchorIst = parseStrictIso(formatIstIsoFromMs(anchorAtMs))!;
  const boardingDate = anchorIst.istDate;
  const allowedDates = new Set<string>([
    parsedNow.istDate,
    addDaysYmdUtc(parsedNow.istDate, 1),
    anchorIst.istDate,
    addDaysYmdUtc(anchorIst.istDate, 1),
  ]);

  const rawHorizonBuffer = clamp(
    ALTERNATIVES_CONFIG.horizonBufferMinMinutes,
    ALTERNATIVES_CONFIG.horizonBufferMaxMinutes,
    ALTERNATIVES_CONFIG.horizonBufferRate * ((anchorAtMs - nowMs) / MS_PER_MINUTE)
  );
  const horizonUntilMs = nowMs + ALTERNATIVES_CONFIG.horizonHours * MS_PER_HOUR;

  const basis: AlternativesBasis = {
    fromStation: normFrom,
    toStation: normTo,
    boardingDate,
    anchor,
    anchorAt: formatIstIsoFromMs(anchorAtMs),
    anchorProvenance,
    requiredTransferMinutes: input.requiredTransferMinutes,
    anchorBufferMinutes: round2(rawAnchorBuffer),
    horizonBufferMinutes: round2(rawHorizonBuffer),
    earliestFeasibleDepartureAt: formatIstIsoFromMs(
      anchorAtMs + input.requiredTransferMinutes * MS_PER_MINUTE
    ),
    horizonUntil: formatIstIsoFromMs(horizonUntilMs),
    warnings,
  };

  const counts: AlternativesCounts = {
    candidates: input.candidates.length,
    listed: 0,
    departedOrCancelled: 0,
    infeasible: 0,
    invalid: 0,
    excluded: 0,
  };

  const runGroups = new Map<string, ValidatedRunRecord[]>();
  const eligiblePool: InternalRankedCandidate[] = [];

  for (const cand of input.candidates) {
    const trainNumber = typeof cand.trainNumber === 'string' ? cand.trainNumber.trim() : '';
    const candFrom = typeof cand.fromStation === 'string' ? cand.fromStation.trim().toUpperCase() : '';
    const candTo = typeof cand.toStation === 'string' ? cand.toStation.trim().toUpperCase() : '';
    const candBoardDate = typeof cand.boardingDate === 'string' ? cand.boardingDate.trim() : '';

    if (
      !trainNumber ||
      cand.dataLabel !== input.dataLabel ||
      candFrom !== normFrom ||
      candTo !== normTo ||
      !VALID_PROVENANCE.has(cand.departureProvenance)
    ) {
      counts.invalid += 1;
      continue;
    }

    const parsedDep = parseStrictIso(cand.departureAt);
    if (!parsedDep) {
      counts.invalid += 1;
      continue;
    }

    if (candBoardDate !== parsedDep.istDate || !allowedDates.has(parsedDep.istDate)) {
      counts.invalid += 1;
      continue;
    }

    if (!retrospective && cand.departureProvenance === 'observed' && parsedDep.ms > nowMs) {
      counts.invalid += 1;
      continue;
    }

    let parsedArr: ParsedIso | null = null;
    if (cand.arrivalAtDestination !== undefined) {
      if (cand.arrivalProvenance !== undefined && !VALID_PROVENANCE.has(cand.arrivalProvenance)) {
        counts.invalid += 1;
        continue;
      }
      parsedArr = parseStrictIso(cand.arrivalAtDestination);
      if (!parsedArr || parsedArr.ms <= parsedDep.ms) {
        counts.invalid += 1;
        continue;
      }
      if (!retrospective && cand.arrivalProvenance === 'observed' && parsedArr.ms > nowMs) {
        counts.invalid += 1;
        continue;
      }
    }

    const trainNumberUpper = trainNumber.toUpperCase();
    if (excludeSet.has(trainNumberUpper)) {
      counts.excluded += 1;
      continue;
    }

    const runKey = `${trainNumberUpper}#${candFrom}#${parsedDep.ms}`;
    const existingGroup = runGroups.get(runKey);
    const rec: ValidatedRunRecord = {
      cand,
      trainNumber,
      trainNumberUpper,
      parsedDep,
      parsedArr,
    };
    if (existingGroup) {
      existingGroup.push(rec);
    } else {
      runGroups.set(runKey, [rec]);
    }
  }

  for (const group of runGroups.values()) {
    const first = group[0]!;
    const duplicateCount = group.length - 1;

    const hasConflictStopOrDeparted = group.some(
      (r) =>
        r.cand.cancelled === true ||
        r.cand.departed === true ||
        r.parsedDep.ms <= nowMs ||
        (!retrospective && r.cand.departureProvenance === 'observed')
    );

    if (hasConflictStopOrDeparted) {
      counts.departedOrCancelled += 1;
      counts.excluded += duplicateCount;
      continue;
    }

    if (first.parsedDep.ms > horizonUntilMs) {
      counts.excluded += group.length;
      continue;
    }

    // Order-independent selection when multiple non-conflicting records share a run key
    const sortedGroup =
      group.length === 1
        ? group
        : [...group].sort((a, b) => {
            const pa = PROVENANCE_BEST_ORDER[a.cand.departureProvenance];
            const pb = PROVENANCE_BEST_ORDER[b.cand.departureProvenance];
            if (pa !== pb) return pa - pb;
            const aa = a.parsedArr ? a.parsedArr.ms : Number.POSITIVE_INFINITY;
            const ab = b.parsedArr ? b.parsedArr.ms : Number.POSITIVE_INFINITY;
            if (aa !== ab) return aa - ab;
            return (a.cand.trainName ?? '').localeCompare(b.cand.trainName ?? '');
          });

    counts.excluded += duplicateCount;
    const chosen = sortedGroup[0]!;
    const { cand, trainNumber, trainNumberUpper, parsedDep, parsedArr } = chosen;

    const rawMargin = (parsedDep.ms - anchorAtMs) / MS_PER_MINUTE - input.requiredTransferMinutes;
    if (rawMargin < 0) {
      counts.infeasible += 1;
      continue;
    }

    const rawCandBuffer = ALTERNATIVES_CONFIG.tierBufferMinutes[cand.departureProvenance];
    const rawTotalBuffer = rawAnchorBuffer + rawCandBuffer + rawHorizonBuffer;
    const rawPessimistic = rawMargin - rawTotalBuffer;

    let marginTier: 'SAFE' | 'WATCH' | 'AT_RISK';
    let tierReason: AlternativeReasonCode;
    if (rawPessimistic >= ALTERNATIVES_CONFIG.thresholdsMinutes.safeMin) {
      marginTier = 'SAFE';
      tierReason = 'MARGIN_SAFE';
    } else if (rawPessimistic >= ALTERNATIVES_CONFIG.thresholdsMinutes.watchMin) {
      marginTier = 'WATCH';
      tierReason = 'MARGIN_WATCH';
    } else {
      marginTier = 'AT_RISK';
      tierReason = 'MARGIN_TIGHT';
    }

    const reasons: AlternativeReasonCode[] = [tierReason];
    if (rawPessimistic < 0) {
      reasons.push('MARGIN_ONLY_WITHOUT_BUFFER');
    }
    reasons.push(provenanceReason(cand.departureProvenance));
    if (!parsedArr) {
      reasons.push('ARRIVAL_AT_DESTINATION_UNKNOWN');
    }
    if (retrospective) {
      reasons.push('RETROSPECTIVE_RECORDED');
    }

    const explanation = buildOptionExplanation({
      trainNumber,
      istHm: parsedDep.istHm,
      istDate: parsedDep.istDate,
      nowIstDate: parsedNow.istDate,
      provenance: cand.departureProvenance,
      rawMargin,
      rawBuffer: rawTotalBuffer,
      rawPessimistic,
      requiredTransferMinutes: input.requiredTransferMinutes,
      fromStation: normFrom,
      retrospective,
    });

    const option: RankedAlternative = {
      rank: 0,
      trainNumber,
      ...(cand.trainName ? { trainName: cand.trainName } : {}),
      departureAt: formatIstIsoFromMs(parsedDep.ms),
      ...(parsedArr ? { arrivalAtDestination: formatIstIsoFromMs(parsedArr.ms) } : {}),
      ...(parsedArr && cand.arrivalProvenance ? { arrivalProvenance: cand.arrivalProvenance } : {}),
      provenance: cand.departureProvenance,
      marginMinutes: round2(rawMargin),
      bufferMinutes: round2(rawTotalBuffer),
      pessimisticMarginMinutes: round2(rawPessimistic),
      marginTier,
      dataLabel: input.dataLabel,
      reasons,
      explanation,
      seatDisclaimer: SEAT_DISCLAIMER,
    };

    eligiblePool.push({
      option,
      tierRank: TIER_SORT_ORDER[marginTier],
      arrivalMsOrInf: parsedArr ? parsedArr.ms : Number.POSITIVE_INFINITY,
      departureMs: parsedDep.ms,
      trainNumber: trainNumberUpper,
    });
  }

  eligiblePool.sort((a, b) => {
    if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
    if (a.arrivalMsOrInf !== b.arrivalMsOrInf) return a.arrivalMsOrInf - b.arrivalMsOrInf;
    if (a.departureMs !== b.departureMs) return a.departureMs - b.departureMs;
    return a.trainNumber.localeCompare(b.trainNumber);
  });

  const alternatives = eligiblePool
    .slice(0, ALTERNATIVES_CONFIG.maxListed)
    .map((entry, idx) => ({
      ...entry.option,
      rank: idx + 1,
    }));

  counts.listed = alternatives.length;
  counts.truncated = Math.max(0, eligiblePool.length - alternatives.length);

  return {
    basis,
    alternatives,
    counts,
  };
}
