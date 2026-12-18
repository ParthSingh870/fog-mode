import type { AlternativeOption, DataLabel, JourneyStatus, Provenance, RiskEvaluation } from '../../shared/types';
import type { PublicJourneySummary } from './api';

// B2 wire subset until the shared AlternativesResponse lands in this checkout.
const statuses = ['OK','NO_DESTINATION','NOT_ELIGIBLE','NO_TRAINS_FOUND','NO_FEASIBLE_OPTIONS',
  'BUDGET_PROTECTED','UPSTREAM_UNAVAILABLE'] as const;
type Copy = { en: string; hinglish: string };
export interface Alternatives {
  journeyId: string;
  availability: typeof statuses[number];
  reasonCode: string | null;
  message: Copy;
  dataLabel: DataLabel;
  retrospective: boolean;
  evaluatedAt: string;
  fetchedAt: string | null;
  cachedAt: string | null;
  cacheAgeSeconds: number | null;
  partialCoverage?: boolean;
  unsearchedDates?: string[];
  refreshCooldownActive?: boolean;
  seatDisclaimer: string;
  basis: null | {
    fromStation: string; toStation: string; boardingDate: string; anchor: 'ETA_A' | 'NOW';
    anchorAt: string; anchorProvenance: Provenance | null; requiredTransferMinutes: number;
    earliestFeasibleDepartureAt: string; horizonUntil: string; warnings: string[];
    anchorBufferMinutes: number; horizonBufferMinutes: number;
  };
  counts: null | { candidates: number; listed: number; truncated?: number; departedOrCancelled: number;
    infeasible: number; invalid: number; excluded: number };
  alternatives: (AlternativeOption & {
    rank: number; bufferMinutes: number; pessimisticMarginMinutes: number;
    arrivalProvenance?: Provenance; reasons: string[]; explanation: Copy;
  })[];
}

const natural = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const day = (s: string) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const time = (s: string) => typeof s === 'string' && day(s.slice(0, 10)) &&
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?\+05:30$/.test(s);
const origin = (p: unknown) => typeof p === 'string' && ['scheduled','predicted','derived','observed'].includes(p);
const clean = (s: unknown) => typeof s === 'string' && !!s.trim() && s.length <= 1500 &&
  !/Bearer\s|[?&](token|start)=|https?:\/\/|[\u0000-\u001f]/i.test(s);
const copy = (c: Copy) => clean(c?.en) && clean(c?.hinglish);
const codes = (a: string[]) => Array.isArray(a) && a.every(x => typeof x === 'string' && /^[A-Z0-9_]+$/.test(x));

// Validate consistency, not risk thresholds or ranking. Keep the server order intact.
export function validAlternatives(r: Alternatives, j: PublicJourneySummary) {
  if (!r || r.journeyId !== j.journeyId || r.dataLabel !== j.dataMode || r.retrospective !== false ||
      !statuses.includes(r.availability) || !time(r.evaluatedAt) || !copy(r.message) ||
      r.seatDisclaimer !== 'Seat availability not verified. Book on the official railway platform.' ||
      !(r.reasonCode === null || clean(r.reasonCode)) ||
      !Array.isArray(r.alternatives) || r.alternatives.length > 5 ||
      (r.availability === 'OK') !== (r.alternatives.length > 0) ||
      [r.partialCoverage,r.refreshCooldownActive].some(x => x !== undefined && typeof x !== 'boolean') ||
      (r.refreshCooldownActive && r.availability !== 'UPSTREAM_UNAVAILABLE') ||
      (r.unsearchedDates !== undefined && (!Array.isArray(r.unsearchedDates) ||
        !r.unsearchedDates.every(day) || (r.unsearchedDates.length && !r.partialCoverage)))) return false;
  const { basis: b, counts: c } = r;
  if (b === null) return c === null && r.fetchedAt === null && r.cachedAt === null && r.cacheAgeSeconds === null &&
    !r.partialCoverage && !['OK','NO_TRAINS_FOUND','NO_FEASIBLE_OPTIONS'].includes(r.availability);
  const now = Date.parse(r.evaluatedAt);
  if (!b || !c || !j.destinationStation || b.fromStation !== j.interchangeStation || b.toStation !== j.destinationStation ||
      !['OK','NO_TRAINS_FOUND','NO_FEASIBLE_OPTIONS','UPSTREAM_UNAVAILABLE'].includes(r.availability) ||
      b.requiredTransferMinutes !== j.requiredTransferMinutes || !time(b.anchorAt) ||
      b.boardingDate !== b.anchorAt.slice(0,10) || !codes(b.warnings) ||
      !['NOW','ETA_A'].includes(b.anchor) || !(b.anchorProvenance === null || origin(b.anchorProvenance)) ||
      Date.parse(b.anchorAt) < now || (b.anchor === 'NOW' && Date.parse(b.anchorAt) !== now) ||
      (b.anchor === 'ETA_A' && !['predicted','derived','observed'].includes(b.anchorProvenance ?? '')) ||
      !time(b.earliestFeasibleDepartureAt) || !time(b.horizonUntil) ||
      Math.abs(Date.parse(b.horizonUntil) - now - 12 * 3600000) >= 1000 ||
      Math.abs(Date.parse(b.earliestFeasibleDepartureAt) - Date.parse(b.anchorAt) - j.requiredTransferMinutes * 60000) >= 1000 ||
      ![b.anchorBufferMinutes,b.horizonBufferMinutes].every(x => Number.isFinite(x) && x >= 0) ||
      ![c.candidates,c.listed,c.departedOrCancelled,c.infeasible,c.invalid,c.excluded,
        c.truncated === undefined ? 0 : c.truncated].every(natural) ||
      c.listed !== r.alternatives.length || c.listed > c.candidates ||
      (r.availability === 'NO_TRAINS_FOUND' && c.candidates !== 0) ||
      !r.fetchedAt || !time(r.fetchedAt) || r.cachedAt !== r.fetchedAt || !natural(r.cacheAgeSeconds) ||
      r.cacheAgeSeconds !== Math.max(0, Math.round((now - Date.parse(r.fetchedAt)) / 1000))) return false;
  const runs = new Set<string>();
  return r.alternatives.every((o, index) => {
    if (!o || o.rank !== index + 1 || o.dataLabel !== j.dataMode || o.seatDisclaimer !== r.seatDisclaimer ||
        !clean(o.trainNumber) || (o.trainName !== undefined && !clean(o.trainName)) ||
        !time(o.departureAt) || !origin(o.provenance) || o.provenance === 'observed' ||
        Date.parse(o.departureAt) < Date.parse(b.earliestFeasibleDepartureAt) ||
        Date.parse(o.departureAt) > Date.parse(b.horizonUntil) ||
        r.unsearchedDates?.includes(o.departureAt.slice(0,10)) ||
        (o.arrivalAtDestination !== undefined && (!time(o.arrivalAtDestination) ||
          Date.parse(o.arrivalAtDestination) <= Date.parse(o.departureAt))) ||
        (o.arrivalProvenance !== undefined && (!o.arrivalAtDestination || !origin(o.arrivalProvenance) ||
          o.arrivalProvenance === 'observed')) ||
        !['SAFE','WATCH','AT_RISK'].includes(o.marginTier) || !copy(o.explanation) || !codes(o.reasons) ||
        !o.reasons.includes(o.marginTier === 'AT_RISK' ? 'MARGIN_TIGHT' : 'MARGIN_' + o.marginTier) ||
        !o.reasons.includes(o.provenance === 'scheduled' ? 'DEPARTURE_SCHEDULE_ONLY' : 'DEPARTURE_' + o.provenance.toUpperCase()) ||
        ![o.marginMinutes,o.bufferMinutes,o.pessimisticMarginMinutes].every(Number.isFinite) ||
        o.marginMinutes < 0 || o.bufferMinutes < 0 ||
        Math.abs(o.marginMinutes - o.bufferMinutes - o.pessimisticMarginMinutes) > 0.016 ||
        Math.abs((Date.parse(o.departureAt) - Date.parse(b.earliestFeasibleDepartureAt))/60000 - o.marginMinutes) > 0.025)
      return false;
    const key = o.trainNumber.toUpperCase() + ':' + o.departureAt.slice(0,10);
    if (runs.has(key)) return false;
    runs.add(key);
    return true;
  });
}

export function searchEligible(status: JourneyStatus, ev?: RiskEvaluation) {
  if (status === 'RESOLVED_MISSED_CONFIRMED' || status === 'RESOLVED_MISSED') return true;
  return status === 'ACTIVE' && !!ev && !ev.stale && ['AT_RISK','CRITICAL','MISSED'].includes(ev.level);
}

export function superseded(r: Alternatives, ev?: RiskEvaluation) {
  return !!ev && (ev.stale || Date.parse(ev.evaluatedAt) > Date.parse(r.evaluatedAt) ||
    (r.basis?.anchor === 'ETA_A' && !!ev.etaA && Math.abs(Date.parse(ev.etaA.at) - Date.parse(r.basis.anchorAt)) >= 1000));
}
