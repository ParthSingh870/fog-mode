import type {
  CreateJourneyInput, JourneyRiskResult, PublicJourneySummary,
  PublicJourneyDetailResult, PublicJourneyHistoryResult,
  createJourney, createTelegramBindingLink, listJourneyNotifications, acknowledgeJourney, stopJourney,
} from '../../backend/services/journeyService';
import type { DataLabel, JourneyStatus, RiskEvaluation, TimePoint } from '../../shared/types';
import { PROFILE_MINUTES } from '../../shared/types';
import { validAlternatives, type Alternatives } from './alternatives';

export type { PublicJourneySummary, JourneyRiskResult };

export class ApiError extends Error {}
export type HistoryPage = Awaited<ReturnType<typeof listJourneyNotifications>>;
type Created = Awaited<ReturnType<typeof createJourney>>;
type Binding = Awaited<ReturnType<typeof createTelegramBindingLink>>;

export const lifecycle: Record<JourneyStatus, string> = {
  ACTIVE: 'Active', STOPPED: 'Stopped', STOPPED_BY_USER: 'Stopped by you',
  RESOLVED_MISSED: 'Closed · legacy journey, backup search unavailable',
  RESOLVED_MISSED_CONFIRMED: 'Closed · missed connection confirmed by train times',
  COMPLETED_OUTCOME_UNKNOWN: 'Completed · outcome unknown', RESOLVED_MADE: 'Connection made',
};

export function continuousMode(mode: DataLabel, setting?: string) {
  if (setting && setting !== 'fixed' && setting !== 'continuous' ||
      mode === 'LIVE' && setting === 'fixed' || mode === 'RECORDED' && setting === 'continuous')
    throw new ApiError('Check the monitoring mode for this data source.');
  return mode === 'LIVE' || setting === 'continuous';
}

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
const alertKinds = ['ESCALATION', 'REMINDER', 'RECOVERY', 'UNKNOWN_NOTICE', 'MISSED_ESTIMATED', 'MISSED_CONFIRMED', 'ESTIMATED_MISSED_CLEARED'];
const validKey = (key: unknown) => typeof key === 'string' && !!key.trim() && key.length <= 160;
const validStatus = (value: unknown) => typeof value === 'string' && Object.hasOwn(lifecycle, value);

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
      (ev.assessmentAgeMinutesA ?? 0) < 0 || (ev.assessmentAgeMinutesB ?? 0) < 0 ||
      [ev.sourceUpdatedAtA, ev.sourceUpdatedAtB, ev.scheduledArrivalA, ev.scheduledDepartureB, ev.projectedAt]
        .some(value => value !== undefined && !timestamp(value)) ||
      (ev.projectedAt !== undefined && Date.parse(ev.projectedAt) < Date.parse(ev.evaluatedAt)) ||
      (ev.totalBufferMinutes ?? 0) < 0 ||
      [ev.ageMinutesA, ev.ageMinutesB, ev.assessmentAgeMinutesA, ev.assessmentAgeMinutesB,
        ev.availableMinutes, ev.connectionGapMinutes, ev.marginMinutes, ev.timeUntilDepartureMinutes,
        ev.totalBufferMinutes, ev.pessimisticMarginMinutes]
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
  const sessions = new WeakMap<PublicJourneySummary, {
    token: string; binding?: Binding; mock: boolean; searching?: boolean; refreshAfter?: number; stopped?: boolean;
  }>();
  async function request<T>(path: string, signal: AbortSignal, input?: object, token?: string): Promise<T> {
    if (/[\\?#\s]/.test(base) || (!/^\/(?!\/)/.test(base) &&
        !/^https:\/\/[^/@]+(?:\/|$)/i.test(base) &&
        !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(base)))
      throw new ApiError('Use a secure API address or a local development server.');
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(base.replace(/\/+$/, '') + path, {
        method: input ? 'POST' : 'GET',
        headers: { ...(input && { 'Content-Type': 'application/json' }),
          ...(token && { Authorization: 'Bearer ' + token }) },
        body: input ? JSON.stringify(input) : undefined,
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([deadline, signal]),
      });
      if (!response.ok) {
        if (response.status === 401) throw new ApiError('Journey access expired or invalid. Check your session.');
        if (response.status === 400) {
          const body = await response.json().catch(() => null);
          if (token) throw new ApiError('Action unavailable. Refresh the journey and try again.');
          if (body?.error?.code === 'INVALID_ACTION') throw new ApiError('The service does not support this journey mode. Check the selected API.');
          throw new ApiError('Check both train numbers, origin dates, interchange code and transfer time (1–240 minutes).');
        }
        if (response.status === 404) throw new ApiError('Journey or service not found. Check your connection to the service.');
        throw new ApiError('The journey service is unavailable. Please try again shortly.');
      }
      return await response.json() as T;
    } catch (error) {
      if (deadline.aborted) throw new ApiError('The check timed out. Check your connection and try again.');
      if (error instanceof SyntaxError) throw new ApiError(invalid);
      throw error;
    }
  }

  function session(j: PublicJourneySummary) {
    const value = sessions.get(j);
    if (!value) throw new ApiError('Journey access unavailable. Return to Setup.');
    return value;
  }
  async function protectedRequest<T extends { journeyId: string }>(
    j: PublicJourneySummary, path: string, signal: AbortSignal, body?: object,
  ) {
    const result = await request<T>('/journeys/' + encodeURIComponent(j.journeyId) + '/' + path,
      signal, body, session(j).token);
    if (result?.journeyId !== j.journeyId || JSON.stringify(result).includes(session(j).token))
      throw new ApiError(invalid);
    return result;
  }

  return {
    async stalled(signal: AbortSignal) {
      const health = await request<{ monitorStalled: boolean }>('/health', signal);
      if (typeof health?.monitorStalled !== 'boolean') throw new ApiError(invalid);
      return health.monitorStalled;
    },
    async create(input: CreateJourneyInput, signal: AbortSignal) {
      const result = await request<Created>(
        '/journeys', signal, input);
      const j = result?.journey;
      if (!j || typeof j.journeyId !== 'string' || !j.journeyId || j.journeyId !== result.journeyId ||
          j.dataMode !== input.dataMode || j.status !== 'ACTIVE' ||
          j.trainANumber !== input.trainANumber || j.trainBNumber !== input.trainBNumber ||
          j.trainADate !== input.trainADate || j.trainBDate !== input.trainBDate ||
          j.interchangeStation !== input.interchangeStation || j.profilePreset !== input.profilePreset ||
          j.destinationStation !== input.destinationStation ||
          !Number.isInteger(j.requiredTransferMinutes) || j.requiredTransferMinutes < 1 ||
          j.requiredTransferMinutes > 240 || typeof j.telegramLinked !== 'boolean' || !timestamp(j.createdAt) ||
          (input.requiredTransferMinutes === undefined && input.profilePreset !== 'custom' &&
            j.requiredTransferMinutes !== PROFILE_MINUTES[input.profilePreset]) ||
          (input.requiredTransferMinutes !== undefined && input.requiredTransferMinutes !== j.requiredTransferMinutes)) {
        throw new ApiError(invalid);
      }
      if (typeof result.token !== 'string' || !/^\S+$/.test(result.token) || result.token === j.journeyId ||
          !/^[a-zA-Z0-9_-]+$/.test(j.journeyId) || JSON.stringify(j).includes(result.token)) throw new ApiError(invalid);
      sessions.set(j, { token: result.token, mock: result.mock === true,
        binding: result.telegramLinkExpiresAt ? {
          journeyId: j.journeyId, telegramDeepLink: result.telegramDeepLink,
          expiresAt: result.telegramLinkExpiresAt,
          expiresInSeconds: (Date.parse(result.telegramLinkExpiresAt) - Date.parse(j.createdAt)) / 1000,
        } : undefined });
      return j;
    },
    isMock(j: PublicJourneySummary) { return sessions.get(j)?.mock === true; },
    refreshDelay(j: PublicJourneySummary) {
      return Math.max(0, (sessions.get(j)?.refreshAfter ?? 0) - performance.now());
    },
    async alternatives(j: PublicJourneySummary, signal: AbortSignal) {
      const state = session(j);
      if (j.dataMode === 'RECORDED' || state.stopped) throw new ApiError('Search is closed for this journey.');
      if (state.searching || (state.refreshAfter ?? 0) > performance.now())
        throw new ApiError('A search was started recently. Please wait before refreshing.');
      signal.throwIfAborted();
      state.searching = true;
      if (j.dataMode === 'LIVE') state.refreshAfter = performance.now() + 60_000;
      try {
        const result = await protectedRequest<Alternatives>(j, 'alternatives', signal);
        signal.throwIfAborted();
        if (state.stopped || !validAlternatives(result, j)) throw new ApiError(invalid);
        if (result.refreshCooldownActive || result.reasonCode === 'REFRESH_COOLDOWN_ACTIVE')
          state.refreshAfter = performance.now() + 60_000;
        return result;
      } finally {
        state.searching = false;
      }
    },
    async summary(j: PublicJourneySummary, signal: AbortSignal) {
      const detail = await request<PublicJourneyDetailResult>('/journeys/' + encodeURIComponent(j.journeyId), signal);
      const current = detail?.journey;
      if (!current || current.journeyId !== j.journeyId || current.dataMode !== j.dataMode ||
          current.profilePreset !== j.profilePreset || current.requiredTransferMinutes !== j.requiredTransferMinutes ||
          current.destinationStation !== j.destinationStation ||
          current.interchangeStation !== j.interchangeStation || typeof current.telegramLinked !== 'boolean' ||
          current.trainANumber !== j.trainANumber || current.trainBNumber !== j.trainBNumber ||
          current.trainADate !== j.trainADate || current.trainBDate !== j.trainBDate ||
          (current.lastCheckedAt !== undefined && !timestamp(current.lastCheckedAt)) ||
          !validStatus(current.status) || detail.lifecycle?.status !== current.status ||
          !levels.includes(detail.lifecycle.confirmedLevel) ||
          [detail.trainASummary, detail.trainBSummary].some((train, i) =>
            train?.label !== j.dataMode || train.trainNumber !== (i ? j.trainBNumber : j.trainANumber) ||
            train.startDate !== (i ? j.trainBDate : j.trainADate) ||
            (train.interchangeCall && train.interchangeCall.stationCode !== j.interchangeStation)))
        throw new ApiError(invalid);
      verifyRisk({ ...detail.currentRisk, journeyId: current.journeyId }, j);
      return detail;
    },
    async transitions(j: PublicJourneySummary, signal: AbortSignal) {
      const page = await request<PublicJourneyHistoryResult>(
        '/journeys/' + encodeURIComponent(j.journeyId) + '/history?limit=100', signal);
      if (page?.journeyId !== j.journeyId || page.dataMode !== j.dataMode ||
          !validStatus(page.status) || !Array.isArray(page.history) ||
          (page.historyHasMore !== undefined && typeof page.historyHasMore !== 'boolean') ||
          (page.historyNextCursor !== undefined && (typeof page.historyNextCursor !== 'string' || !page.historyNextCursor.trim())) ||
          page.history.some(row => !row || !timestamp(row.evaluatedAt) || row.dataLabel !== j.dataMode ||
            !levels.includes(row.level) || typeof row.stale !== 'boolean' || (row.stale && row.level === 'SAFE') ||
            typeof row.decisionReason !== 'string' ||
            !['NONE', 'INTENT_TRIGGERED'].includes(row.alertDecision) ||
            !['NONE','FAILED','PERSISTED_CLAIMED','ALREADY_EXISTS'].includes(row.notificationIntentStatus)))
        throw new ApiError(invalid);
      page.history.sort((a,b) => Date.parse(a.evaluatedAt) - Date.parse(b.evaluatedAt));
      return page;
    },
    async history(j: PublicJourneySummary, signal: AbortSignal, cursor?: string) {
      if (cursor?.includes(session(j).token)) throw new ApiError(invalid);
      const page = await protectedRequest<HistoryPage>(j, 'notifications' +
        (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), signal);
      if (!validStatus(page.status) || !Array.isArray(page.notifications) ||
          !Array.isArray(page.dashboardNotifications) ||
          page.notifications.some(n => !n || !levels.includes(n.level) || !timestamp(n.createdAt) ||
            (n.notificationKey !== undefined && !validKey(n.notificationKey)) ||
            (n.alertKind !== undefined && !alertKinds.includes(n.alertKind)) ||
            !['DASHBOARD','TELEGRAM'].includes(n.channel) ||
            !['SENT','ACKED','CLAIMED','PENDING','FAILED','SUPPRESSED','PERMANENT_FAILED'].includes(n.status)) ||
          page.dashboardNotifications.some(n => !n || n.journeyId !== j.journeyId || n.channel !== 'DASHBOARD' ||
            !validKey(n.notificationKey) || typeof n.messageText !== 'string' ||
            (n.alertKind !== undefined && !alertKinds.includes(n.alertKind)) ||
            /Bearer\s|\?start=|\?token=/i.test(n.messageText) ||
            !levels.includes(n.level) || !timestamp(n.availableAt)) ||
          (page.ack && (page.ack.journeyId !== j.journeyId || !levels.includes(page.ack.ackedLevel) || !timestamp(page.ack.ackedAt))) ||
          (page.nextCursor !== undefined && typeof page.nextCursor !== 'string')) throw new ApiError(invalid);
      return page;
    },
    async acknowledge(j: PublicJourneySummary, signal: AbortSignal, notificationKey: string) {
      if (!validKey(notificationKey) || notificationKey.includes(session(j).token)) throw new ApiError(invalid);
      const result = await protectedRequest<Awaited<ReturnType<typeof acknowledgeJourney>>>(
        j, 'acknowledge', signal, { notificationKey });
      if (result.ack?.journeyId !== j.journeyId || !timestamp(result.ack.ackedAt) ||
          !levels.includes(result.ack.ackedLevel) || typeof result.updated !== 'boolean' ||
          (result.updated && result.ack.ackedNotificationKey !== notificationKey)) throw new ApiError(invalid);
      return result;
    },
    async stop(j: PublicJourneySummary, signal: AbortSignal) {
      const result = await protectedRequest<Awaited<ReturnType<typeof stopJourney>>>(j, 'stop', signal, {});
      if (!validStatus(result.status) || result.status === 'ACTIVE' ||
          result.stopped !== ['STOPPED','STOPPED_BY_USER'].includes(result.status)) throw new ApiError(invalid);
      session(j).stopped = result.stopped;
      return result.status;
    },
    async telegram(j: PublicJourneySummary, signal: AbortSignal) {
      const privateData = session(j);
      const initial = privateData.binding;
      privateData.binding = undefined;
      const binding = initial && (privateData.mock || Date.parse(initial.expiresAt) > Date.now()) ? initial :
        await protectedRequest<Binding>(j, 'telegram/link', signal, {});
      const { telegramDeepLink, expiresAt, expiresInSeconds } = binding;
      const mock = privateData.mock || binding.mock === true;
      if (!timestamp(expiresAt) || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0 ||
          typeof telegramDeepLink !== 'string' || telegramDeepLink.includes(privateData.token) ||
          (!mock && !/^https:\/\/t\.me\/[a-zA-Z0-9_]+\?start=[a-zA-Z0-9_-]+$/.test(telegramDeepLink)))
        throw new ApiError(invalid);
      const deadline = mock ? Date.parse(expiresAt) : Math.min(Date.parse(expiresAt), Date.now() + expiresInSeconds * 1000);
      if (!mock && deadline <= Date.now()) throw new ApiError('Link expired. Request a new one.');
      return { mock, deadline, expiresAt, expiresInSeconds, open() {
        if (!mock && !signal.aborted && Date.now() < deadline)
          window.open(telegramDeepLink, '_blank', 'noopener,noreferrer');
      } };
    },
    async risk(journey: PublicJourneySummary, signal: AbortSignal) {
      const result = await request<JourneyRiskResult>(
        '/journeys/' + encodeURIComponent(journey.journeyId) + '/risk', signal);
      verifyRisk(result, journey);
      const token = sessions.get(journey)?.token;
      if ((token && result.explanation.en.includes(token)) || /Bearer\s|[?&](start|token)=/i.test(result.explanation.en))
        throw new ApiError(invalid);
      return result;
    },
  };
}
