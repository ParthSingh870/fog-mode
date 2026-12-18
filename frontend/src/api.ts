import type {
  CreateJourneyInput, JourneyRiskResult, PublicJourneySummary,
} from '../../backend/services/journeyService';
import type { DataLabel, RiskEvaluation, TimePoint } from '../../shared/types';

export type { PublicJourneySummary, JourneyRiskResult };

export class ApiError extends Error {}

export function describeError(error: unknown) {
  return error instanceof ApiError ? error.message :
    'Could not reach the journey service. Check your connection and try again.';
}

export function readMode(value: string | undefined): DataLabel {
  if (value === undefined) return 'SIMULATED';
  if (value === 'SIMULATED' || value === 'RECORDED' || value === 'LIVE') return value;
  throw new ApiError('Invalid data mode. Check the app configuration.');
}

const invalid = 'The journey service returned incomplete or inconsistent data. Please try again.';
const levels = ['UNKNOWN', 'SAFE', 'WATCH', 'AT_RISK', 'CRITICAL', 'MISSED'];

function timestamp(value: string) {
  return typeof value === 'string' && /T.*(Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function validPoint(point?: TimePoint) {
  return point === undefined || (point && timestamp(point.at) &&
    ['observed', 'predicted', 'scheduled', 'derived'].includes(point.provenance));
}

export function isConfirmedMiss(ev: RiskEvaluation) {
  return ev.level === 'MISSED' && ev.missedCertainty === 'CONFIRMED';
}

function verifyRisk(result: JourneyRiskResult, journey: PublicJourneySummary) {
  const ev = result?.evaluation;
  if (!ev || result.journeyId !== journey.journeyId || ev.dataLabel !== journey.dataMode ||
      !levels.includes(ev.level) || typeof ev.stale !== 'boolean' || !timestamp(ev.evaluatedAt) ||
      !Array.isArray(ev.reasons) || !ev.reasons.every(reason => typeof reason === 'string') ||
      typeof result.explanation?.en !== 'string' || !result.explanation.en.trim() ||
      !validPoint(ev.etaA) || !validPoint(ev.etdB) ||
      (ev.transferState !== undefined && !['BEFORE_ARRIVAL', 'ARRIVED_PROGRESS_UNKNOWN',
        'TRANSFER_CONFIRMED', 'CONNECTING_DEPARTED'].includes(ev.transferState)) ||
      (ev.ageMinutesA ?? 0) < 0 || (ev.ageMinutesB ?? 0) < 0 ||
      [ev.ageMinutesA, ev.ageMinutesB, ev.availableMinutes, ev.timeUntilDepartureMinutes]
        .some(value => value !== undefined && !Number.isFinite(value))) {
    throw new ApiError(invalid);
  }
  if (ev.level !== 'UNKNOWN' && (ev.stale || !ev.etaA || !ev.etdB ||
      ev.etaA.provenance === 'scheduled' || ev.etdB.provenance === 'scheduled' ||
      ev.availableMinutes === undefined ||
      (ev.dataLabel !== 'RECORDED' && (ev.ageMinutesA === undefined || ev.ageMinutesB === undefined ||
        ev.timeUntilDepartureMinutes === undefined || !ev.transferState)))) {
    throw new ApiError(invalid);
  }
  if (ev.level === 'MISSED' && (
    ev.transferState !== 'CONNECTING_DEPARTED' || ev.etdB?.provenance !== 'observed' ||
    (ev.missedCertainty !== 'ESTIMATED' && ev.missedCertainty !== 'CONFIRMED') ||
    isConfirmedMiss(ev) !== (ev.etaA?.provenance === 'observed')
  )) throw new ApiError(invalid);
  return result;
}

export function journeyApi(base: string, timeout = 10_000) {
  async function request<T>(path: string, signal: AbortSignal, input?: CreateJourneyInput): Promise<T> {
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(base.replace(/\/+$/, '') + path, {
        method: input ? 'POST' : 'GET',
        ...(input && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([deadline, signal]),
      });
      if (!response.ok) {
        if (response.status === 400) throw new ApiError('Check your train details, dates and transfer time.');
        if (response.status === 404 && !input) throw new ApiError('Journey not found. Start again from Setup.');
        throw new ApiError('The journey service is unavailable. Please try again shortly.');
      }
      return await response.json() as T;
    } catch (error) {
      if (deadline.aborted) throw new ApiError('The check timed out. Check your connection and try again.');
      if (error instanceof SyntaxError) throw new ApiError(invalid);
      throw error;
    }
  }

  return {
    async create(input: CreateJourneyInput, signal: AbortSignal) {
      // Retain only the public summary. No token, deep link or raw response in app state.
      const result = await request<{ journeyId: string; journey: PublicJourneySummary }>(
        '/journeys', signal, input);
      const j = result?.journey;
      if (!j || typeof j.journeyId !== 'string' || !j.journeyId || j.journeyId !== result.journeyId ||
          j.dataMode !== input.dataMode || j.status !== 'ACTIVE' ||
          j.trainANumber !== input.trainANumber || j.trainBNumber !== input.trainBNumber ||
          j.trainADate !== input.trainADate || j.trainBDate !== input.trainBDate ||
          j.interchangeStation !== input.interchangeStation || j.profilePreset !== input.profilePreset ||
          !Number.isInteger(j.requiredTransferMinutes) || j.requiredTransferMinutes < 1 ||
          j.requiredTransferMinutes > 240 ||
          (input.requiredTransferMinutes !== undefined && input.requiredTransferMinutes !== j.requiredTransferMinutes)) {
        throw new ApiError(invalid);
      }
      return j;
    },
    async risk(journey: PublicJourneySummary, signal: AbortSignal) {
      const result = await request<JourneyRiskResult>(
        '/journeys/' + encodeURIComponent(journey.journeyId) + '/risk', signal);
      return verifyRisk(result, journey);
    },
  };
}
