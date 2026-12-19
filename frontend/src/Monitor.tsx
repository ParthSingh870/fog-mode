import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight, History, Info, MapPin, RefreshCw, ShieldAlert, TrainFront,
} from 'lucide-react';
import type { RiskLevel, TimePoint } from '../../shared/types';
import { formatMinutesAndSeconds } from '../../shared/engine/messages';
import { isConfirmedMiss, lifecycle, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';
import { DataChip, RISK_META, RiskBadge } from './components';
import { stationName } from './journey';
import { monitorJourney, readRecords, type Check } from './monitoring';
import { JourneyControls } from './JourneyControls';
import { AlternativesPanel } from './AlternativesPanel';
import { ActionWindow, verdictPresentation } from './ActionWindow';

const guidance: Record<RiskLevel, string> = {
  SAFE: 'Connection looks comfortable',
  WATCH: 'Watch your connection',
  AT_RISK: 'Connection at risk',
  CRITICAL: 'Critical connection',
  MISSED: 'Connecting train departed',
  UNKNOWN: 'Connection uncertain',
};

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function Train({ name, number, date, point, age, assessmentAge, event, updated, scheduled }: {
  updated?: string;
  scheduled?: string;
  name: string;
  number: string;
  date: string;
  point?: TimePoint;
  age?: number;
  assessmentAge?: number;
  event: string;
}) {
  const provenanceLabel = point ? point.provenance.charAt(0).toUpperCase() + point.provenance.slice(1) : undefined;
  const showAssessmentAge =
    assessmentAge !== undefined &&
    age !== undefined &&
    Math.abs(assessmentAge - age) >= 1 / 60;
  return (
    <div className="train-card">
      <div className="train-card-head">
        <div className="train-card-title">
          <TrainFront size={19} aria-hidden />
          <h3>{name} · {number}</h3>
        </div>
        {provenanceLabel && <span className={`prov-pill ${point?.provenance ?? ''}`}>{provenanceLabel}</span>}
      </div>
      <p className="train-date">Starts {date}</p>
      <div className="train-time-block">
        <span className="train-event-label">{event}</span>
        <strong className="train-event-time tabular">
          {point ? clock.format(Date.parse(point.at)) : 'Unavailable'}
        </strong>
        {scheduled && (
          <p className="train-scheduled tabular">Scheduled: {clock.format(Date.parse(scheduled))}</p>
        )}
      </div>
      <div className="train-meta-row tabular">
        <span>{updated ? 'Source update: ' + clock.format(Date.parse(updated)) : 'Source update: unavailable'}</span>
        <span>
          Update age at check: {age === undefined ? 'unknown' : formatMinutesAndSeconds(age)}
          {showAssessmentAge ? ` (at assessment: ${formatMinutesAndSeconds(assessmentAge)})` : ''}
        </span>
      </div>
    </div>
  );
}

export function Assessment({ journey: j, result, continuous = false, confirmed, lastCheckedAt, backup }: {
  backup?: React.ReactNode;
  confirmed?: RiskLevel;
  continuous?: boolean;
  lastCheckedAt?: string;
  journey: PublicJourneySummary;
  result: JourneyRiskResult;
}) {
  const { evaluation: ev } = result;
  const verdict = verdictPresentation(ev, j.requiredTransferMinutes);
  const title = verdict.headline ?? guidance[ev.level];
  const { Icon } = RISK_META[verdict.tone];
  const departed = ev.transferState === 'CONNECTING_DEPARTED';
  const rawExplanation = result.explanation.en.replace(/^\[(LIVE|SIMULATED|RECORDED)\]\s*/, '');
  const arrived = ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN';
  const remaining = ev.timeUntilDepartureMinutes;
  const hasContradictoryExplanation =
    arrived && !ev.stale && ev.level !== 'UNKNOWN' && /comfortable|\bYou have\s/i.test(rawExplanation);
  const originalGap = ev.connectionGapMinutes ?? ev.availableMinutes;
  const explanation = departed && ev.level !== 'MISSED'
    ? 'Departure was observed. Train times alone cannot tell us whether you boarded.'
    : ev.dataLabel === 'SIMULATED' && ev.reasons.some(r => r === 'MISSING_ARRIVAL_A' || r === 'MISSING_DEPARTURE_B')
      ? continuous
        ? 'Waiting for both simulated trains. Check that the simulation worker is running.'
        : 'No complete simulation for these details. Use Reset demo in Setup to restore the example.'
      : hasContradictoryExplanation
        ? remaining !== undefined && Number.isFinite(remaining) && remaining > 0
          ? `${formatMinutesAndSeconds(remaining)} until expected departure. Your transfer progress is unknown.`
          : 'Your transfer progress is unknown. Check the official station board or ask station staff.'
        : rawExplanation;
  const immediateAction = verdict.advice;

  return <>
    {/* 1. Current connection risk & 2. Recommended immediate action */}
    <section className={'panel verdict ' + verdict.tone} role="status">
      <div className="verdict-top">
        <div className="flex flex-wrap items-center gap-2">
          <RiskBadge level={ev.level} size="lg" />
          <DataChip mode={ev.dataLabel} compact />
        </div>
        <span className="small tabular">
          Evaluated {clock.format(Date.parse(ev.evaluatedAt))} IST
          {ev.projectedAt && Date.parse(ev.projectedAt) !== Date.parse(ev.evaluatedAt)
            ? ` · Projected ${clock.format(Date.parse(ev.projectedAt))} IST`
            : ''}
        </span>
      </div>

      <div className="verdict-headline">
        <Icon size={30} aria-hidden />
        <h1>
          {ev.stale
            ? 'Updates unreliable'
            : ev.level === 'MISSED' && !isConfirmedMiss(ev)
              ? 'Connection may be missed'
              : title}
        </h1>
      </div>

      {verdict.qualifySafe && remaining !== undefined && Number.isFinite(remaining) && remaining > 0 && (
        <p className="mt-2 mb-0 text-sm font-bold tabular">
          {formatMinutesAndSeconds(remaining)} until expected departure.
        </p>
      )}

      <p className="verdict-explain">{explanation}</p>

      {verdict.qualifySafe && (
        <p className="mt-2 mb-0 text-sm font-semibold">
          Evaluated risk is SAFE based on the original transfer gap
          {originalGap !== undefined && Number.isFinite(originalGap) ? ` (${formatMinutesAndSeconds(originalGap)})` : ''}.{' '}
          Guidance reflects unknown transfer progress and remaining departure time.
        </p>
      )}

      {ev.level === 'MISSED' && (
        <p className="mt-2 mb-0 text-sm font-semibold">
          {isConfirmedMiss(ev)
            ? 'Confirmed by observed train times.'
            : 'Estimated from arrival information, not yet confirmed.'}{' '}
          Boarding is not verified.
        </p>
      )}
      {ev.reasons.includes('PLATFORM_CHANGED') && (
        <p className="mt-2 mb-0 text-sm font-semibold">A platform change was reported. Check the station board.</p>
      )}

      <div className="verdict-action-box">
        <ArrowRight size={18} className="mt-0.5" aria-hidden />
        <div>
          <strong>Recommended immediate action</strong>
          <p>{immediateAction}</p>
        </div>
      </div>

      {continuous && (
        <details className="verdict-details">
          <summary>
            Evaluated risk: {ev.level.replace('_', ' ')} ·{' '}
            <strong>Confirmed alert level: {confirmed?.replace('_', ' ') ?? 'Unavailable for this check'}</strong>
          </summary>
          <p className="verdict-policy-note">
            Confirmed alert policy can differ from evaluated risk while fresh updates are being verified.
          </p>
          {lastCheckedAt && Date.parse(lastCheckedAt) !== Date.parse(ev.evaluatedAt) && (
            <p className="verdict-policy-note tabular">
              Last check attempt: {clock.format(Date.parse(lastCheckedAt))} IST (does not indicate newer railway evidence).
            </p>
          )}
        </details>
      )}
    </section>

    {/* 3. Action Window */}
    <ActionWindow evaluation={ev} required={j.requiredTransferMinutes} />
    {backup}

    {/* 4. Incoming and connecting train timings */}
    <section className="panel details" aria-label="Train timings">
      <div className="trains-header">
        <h2>Change at {stationName(j.interchangeStation)}</h2>
        <span className="small">{ev.dataLabel} · All times IST · Required transfer {j.requiredTransferMinutes} min</span>
      </div>
      <div className="trains-flow">
        <Train
          name="First train"
          number={j.trainANumber}
          date={j.trainADate}
          point={ev.etaA}
          event="Arrival"
          age={ev.ageMinutesA}
          assessmentAge={ev.assessmentAgeMinutesA}
          updated={ev.sourceUpdatedAtA}
          scheduled={ev.scheduledArrivalA}
        />
        <div className="interchange-bridge" aria-hidden="true">
          <div className="interchange-pill">
            <MapPin size={16} />
            <span>{j.interchangeStation}</span>
          </div>
          <ArrowRight size={16} />
        </div>
        <Train
          name="Connecting train"
          number={j.trainBNumber}
          date={j.trainBDate}
          point={ev.etdB}
          event="Departure"
          age={ev.ageMinutesB}
          assessmentAge={ev.assessmentAgeMinutesB}
          updated={ev.sourceUpdatedAtB}
          scheduled={ev.scheduledDepartureB}
        />
      </div>
    </section>
  </>;
}

const reasons: Record<string, string> = {
  INITIAL_BASELINE_SAFE: 'First assessment',
  STEADY_SAFE: 'No change in risk',
  AWAITING_SECOND_FRESH_CONFIRMATION: 'Waiting for another fresh update to confirm the change. A repeat reading does not count.',
  WATCH_TWO_FRESH_CONFIRMATIONS: 'Two fresh updates confirmed that the connection needs watching.',
  WATCH_CONFIRMED_WITH_AT_RISK_SECOND_TICK: 'Watch confirmed. The higher risk still needs a fresh check.',
  AT_RISK_TWO_FRESH_CONFIRMATIONS: 'Two fresh updates confirmed the transfer is at risk.',
  CRITICAL_IMMEDIATE_ESCALATION: 'Urgent risk · the policy acts immediately rather than waiting for another update.',
  CRITICAL_TIME_BASED_ESCALATION: 'Time is running out',
  CACHED_READ_NO_CONFIRMATION: 'Cached update cannot confirm an alert',
  AWAITING_RECOVERY_CONFIRMATION: 'The transfer looks easier. Another fresh update is needed to confirm recovery.',
  CACHED_READ_NO_RECOVERY: 'A repeated reading cannot confirm recovery.',
  CONFIRMED_RECOVERY_TO_SAFE: 'Recovery confirmed',
  CONFIRMED_RECOVERY_TO_SAFE_NO_PRIOR_CHANNEL_ALERT: 'Recovery confirmed. No prior alert was sent.',
  CONFIRMED_IMPROVEMENT_TO_WATCH: 'Improved to WATCH. Transfer is still tight.',
  CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING: 'Improved to WATCH. No recovery notice needed.',
  CRITICAL_REMINDER_SUPPRESSED_BY_ACK: 'Reminder withheld after acknowledgment',
};

export function RiskHistory({ check, mode }: { check: Check; mode: PublicJourneySummary['dataMode'] }) {
  const rows = check.transitions?.history;
  return (
    <section className="panel risk-log" aria-label="Risk history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="section-title">
          <History size={20} aria-hidden />
          <h2>Risk history</h2>
        </div>
        <DataChip mode={mode} compact />
      </div>
      <p className="small mt-1 mb-0">Oldest first · An alert decision is not proof of delivery.</p>
      {check.transitionsError && <p className="error" role="alert">History unavailable. {check.transitionsError}</p>}
      {rows?.length === 0 && <p className="mt-3 text-sm text-slate-600">
        {check.transitions?.historyHasMore
          ? 'This history page has no entries. Additional records may be available.'
          : 'Waiting for the first monitoring check.'}
      </p>}
      <ol>
        {rows?.map((row, i) => (
          <li key={row.evaluatedAt + i}>
            <div className="risk-log-head">
              <RiskBadge level={row.level} size="sm" />
              <time className="tabular" dateTime={row.evaluatedAt}>{clock.format(Date.parse(row.evaluatedAt))} IST</time>
            </div>
            <p>
              {row.stale
                ? 'Updates unreliable'
                : (Object.hasOwn(reasons, row.decisionReason) ? reasons[row.decisionReason] : undefined) ??
                  (row.decisionReason.endsWith('_SUPPRESSED_BY_ACK') ? 'Already acknowledged' : 'Assessment recorded')}
            </p>
            <p className="small">
              {row.dataLabel} ·{' '}
              {row.notificationIntentStatus === 'FAILED'
                ? 'Alert request failed'
                : row.notificationIntentStatus === 'ALREADY_EXISTS'
                  ? 'Alert already requested'
                  : row.alertDecision === 'INTENT_TRIGGERED'
                    ? 'Alert requested'
                    : 'No alert requested'}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function Monitor({ journey, api, continuous, alternatives, closed, setClosed }: {
  alternatives?: boolean;
  journey: PublicJourneySummary;
  api: ReturnType<typeof journeyApi>;
  continuous: boolean;
  closed?: PublicJourneySummary['status'];
  setClosed: (status: PublicJourneySummary['status']) => void;
}) {
  const [check, setCheck] = useState<Check>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  const newest = useRef(-Infinity);
  const newestProjection = useRef(-Infinity);
  const last = useRef<string | undefined>(undefined);

  useEffect(() => {
    function changed() {
      setHidden(document.hidden);
      if (!document.hidden && !closed) setCheck(undefined);
    }
    if (continuous) document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, [continuous, closed]);

  useEffect(() => {
    if (closed || busy || (continuous && hidden)) return;
    return monitorJourney(api, journey, continuous, snapshot => {
      newest.current = snapshot.latestEvaluation ?? newest.current;
      newestProjection.current = snapshot.latestProjection ?? newestProjection.current;
      if (snapshot.result) last.current = snapshot.result.evaluation.evaluatedAt;
      setCheck(snapshot);
      if (snapshot.terminal) {
        setClosed(snapshot.terminal);
      }
    }, undefined, newest.current, newestProjection.current);
  }, [api, journey, continuous, refresh, hidden, busy, closed, setClosed]);

  // A stop can land between polls. Read the final records once, never restart risk polling.
  useEffect(() => {
    if (!closed) return;
    const controller = new AbortController();
    void readRecords(api, journey, controller.signal).then(records => {
      if (!controller.signal.aborted) {
        setCheck(previous => ({
          ...previous,
          ...records,
          transitionsError: records.transitionsError,
          historyError: records.historyError,
        }));
      }
    });
    return () => controller.abort();
  }, [api, journey, closed]);

  const retry = () => { setCheck(undefined); setRefresh(n => n + 1); };
  const backup = continuous && alternatives && (
    <AlternativesPanel journey={journey} api={api} busy={busy}
      evaluation={check?.result?.evaluation} status={closed ?? journey.status} />
  );
  const label = closed
    ? lifecycle[closed]
    : !continuous
      ? journey.dataMode === 'RECORDED'
        ? 'Reconstructed from observations, not live predictions'
        : 'Fixed demo · No live tracking'
      : check?.summary || check?.history
        ? journey.dataMode === 'SIMULATED'
          ? 'Active · Checking every 4 seconds'
          : 'Active · Checking every minute'
        : 'Monitoring status unverified';

  return (
    <div className="monitor mx-auto">
      <div className="monitor-status-bar">
        <div className="monitor-status-info" role="status">
          <DataChip mode={journey.dataMode} compact />
          <span>{label}</span>
        </div>
        {continuous && !closed && check?.result && (
          <button type="button" disabled={busy} className="btn-secondary" onClick={retry}>
            <RefreshCw size={15} aria-hidden /> Refresh
          </button>
        )}
      </div>

      {continuous && !closed && journey.dataMode === 'SIMULATED' && (
        <p className="monitor-subbar tabular">
          Demo time advances about 15 minutes per update. After six checks the clock holds; the journey stays active.
          {check?.result && ' Last evaluation: ' + clock.format(Date.parse(check.result.evaluation.evaluatedAt)) + ' IST.'}
          {check?.stalled === false && ' Service responding.'}
        </p>
      )}

      {!closed && check?.syncing && (
        <div className="banner-alert banner-info" role="status">
          <Info size={18} aria-hidden />
          <span>Updates arrived at different times. Refreshing the alert level…</span>
        </div>
      )}
      {!closed && check?.summaryError && (
        <div className="banner-alert" role="alert">
          <ShieldAlert size={18} aria-hidden />
          <span>Journey summary unavailable. {check.summaryError}</span>
        </div>
      )}
      {continuous && check && !closed && check.stalled !== false && (
        <div role="alert" className="banner-alert">
          <ShieldAlert size={18} aria-hidden />
          <span>
            {check.stalled ? 'Monitoring has stalled.' : 'Monitoring service health unavailable.'} Check station updates before relying on cached times.
          </span>
        </div>
      )}

      {closed ? (
        <>
          <section className="panel">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2>{lifecycle[closed]}</h2>
              <DataChip mode={journey.dataMode} compact />
            </div>
            <p className="small mt-1">{journey.dataMode} · {closed}</p>
            <p className="mt-2 mb-0 text-slate-700">Monitoring has ended. No further automatic checks.</p>
          </section>
          {closed === 'RESOLVED_MISSED_CONFIRMED' && check?.result && isConfirmedMiss(check.result.evaluation) && (
            <Assessment journey={journey} result={check.result} continuous />
          )}
          {backup}
        </>
      ) : !check ? (
        <p role="status" className="panel font-semibold text-slate-700">Checking both trains…</p>
      ) : check.result && (!continuous || check.stalled === false || check.result.evaluation.level !== 'SAFE') ? (
        <Assessment
          journey={journey}
          result={check.result}
          continuous={continuous}
          confirmed={check.confirmed}
          lastCheckedAt={check.summary?.journey.lastCheckedAt}
          backup={backup}
        />
      ) : (
        <div className="panel space-y-3">
          <h1>Check unavailable</h1>
          <p role="alert" className="error">{check.riskError}</p>
          {last.current && <p className="small tabular">Last successful assessment: {clock.format(Date.parse(last.current))} IST</p>}
          <button type="button" disabled={busy} className="primary" onClick={retry}>Retry check</button>
        </div>
      )}

      {/* 5. Notifications and acknowledgment */}
      {continuous && (
        <JourneyControls
          api={api}
          journey={journey}
          check={check}
          closed={!!closed}
          busy={busy}
          setBusy={setBusy}
          close={setClosed}
          section="notifications"
        />
      )}

      {/* 6. Risk history */}
      {continuous && check && <RiskHistory check={check} mode={journey.dataMode} />}

      {/* 7. Telegram and monitoring controls */}
      {continuous && (
        <JourneyControls
          api={api}
          journey={journey}
          check={check}
          closed={!!closed}
          busy={busy}
          setBusy={setBusy}
          close={setClosed}
          section="controls"
        />
      )}

      {continuous && !closed && (
        <p className="small m-0 px-1">Reloading or closing this tab loses access to the controls. It does not stop monitoring.</p>
      )}
      <div>
        <a className="text-action" href="#setup">← Back to setup</a>
      </div>
    </div>
  );
}
