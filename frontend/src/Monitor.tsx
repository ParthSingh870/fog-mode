import { useEffect, useRef, useState } from 'react';
import {
  CircleCheck, CircleHelp, Clock3, Info, RefreshCw, TrainFront, TriangleAlert, type LucideIcon,
} from 'lucide-react';
import type { RiskLevel, TimePoint } from '../../shared/types';
import { formatMinutesAndSeconds } from '../../shared/engine/messages';
import { isConfirmedMiss, lifecycle, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';
import { stationName } from './journey';
import { monitorJourney, readRecords, type Check } from './monitoring';
import { JourneyControls } from './JourneyControls';

const guidance: Record<RiskLevel, [string, string, LucideIcon]> = {
  SAFE: ['Connection looks comfortable', 'Keep checking for changes before you transfer.', CircleCheck],
  WATCH: ['Watch your connection', 'Check departure updates and confirm your platform.', Clock3],
  AT_RISK: ['Connection at risk', 'Check your platform now and be ready to change trains. Ask about backup options.', TriangleAlert],
  CRITICAL: ['Critical connection', 'Confirm departure with station staff now and check backup trains.', TriangleAlert],
  MISSED: ['Connecting train departed', 'Ask station staff about the next available service.', TriangleAlert],
  UNKNOWN: ['Connection uncertain', 'Check both trains with station staff before relying on this connection.', CircleHelp],
};

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function Train({ name, number, date, point, age, event, updated, scheduled }: {
  updated?: string; scheduled?: string;
  name: string; number: string; date: string; point?: TimePoint; age?: number; event: string;
}) {
  return <div className="train">
    <div className="flex items-center gap-2">
      <TrainFront size={20} aria-hidden /><h3>{name} · {number}</h3>
    </div>
    <p>Starts {date}</p>
    <strong>{event}: {point ? clock.format(Date.parse(point.at)) : 'Unavailable'}</strong>
    {scheduled && <p>Scheduled: {clock.format(Date.parse(scheduled))}</p>}
    {updated && <p>Source update: {clock.format(Date.parse(updated))}</p>}
    <p>{point ? point.provenance.charAt(0).toUpperCase() + point.provenance.slice(1) + ' · ' : ''}
      Update age at check: {age === undefined ? 'unknown' : formatMinutesAndSeconds(age)}</p>
  </div>;
}

export function Assessment({ journey: j, result, continuous = false, confirmed }: {
  confirmed?: RiskLevel;
  continuous?: boolean;
  journey: PublicJourneySummary; result: JourneyRiskResult;
}) {
  const { evaluation: ev } = result;
  const [title, action, Icon] = guidance[ev.level];
  const afterArrival = ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' || ev.transferState === 'TRANSFER_CONFIRMED';
  const departed = ev.transferState === 'CONNECTING_DEPARTED';
  const minutes = afterArrival ? ev.timeUntilDepartureMinutes : ev.availableMinutes;
  const explanation = departed && ev.level !== 'MISSED'
    ? 'Departure was observed. Train times alone cannot tell us whether you boarded.'
    : ev.dataLabel === 'SIMULATED' && ev.reasons.some(r => r === 'MISSING_ARRIVAL_A' || r === 'MISSING_DEPARTURE_B')
      ? continuous ? 'Waiting for both simulated trains. Check that the simulation worker is running.'
        : 'No complete simulation for these details. Use Reset demo in Setup to restore the example.'
      : result.explanation.en.replace(/^\[(LIVE|SIMULATED|RECORDED)\]\s*/, '');
  return <>
    <section className={'panel verdict ' + ev.level} role="status">
      <strong className="small">{ev.dataLabel} · Evaluated risk: {ev.level.replace('_', ' ')}</strong>
      <div className="flex items-center gap-3"><Icon size={30} aria-hidden />
        <h1>{ev.stale ? 'Updates unreliable' :
          ev.level === 'MISSED' && !isConfirmedMiss(ev) ? 'Connection may be missed' : title}</h1>
      </div>
      <p>{action}</p>
      {continuous && <p className="small">Confirmed alert level: {confirmed?.replace('_', ' ') ?? 'Unavailable for this check'}.
        {' '}This can differ from the current risk while updates are being confirmed.</p>}
      {ev.level === 'MISSED' && <p>{isConfirmedMiss(ev) ? 'Confirmed by observed train times.' :
        'Estimated from arrival information, not yet confirmed.'} Boarding is not verified.</p>}
      <dl className="grid grid-cols-2 gap-4">
        <div><dt>{afterArrival ? 'Until expected departure' : 'Transfer window'}</dt>
          <dd>{departed ? 'Departed' : minutes === undefined || ev.stale ? 'Unavailable' :
            afterArrival && minutes <= 0 ? 'Time passed' : formatMinutesAndSeconds(minutes)}</dd></div>
        <div><dt>Time needed</dt><dd>{j.requiredTransferMinutes} min</dd></div>
        <div><dt>Uncertainty buffer</dt><dd>{ev.stale || ev.totalBufferMinutes === undefined ?
          'Unavailable' : formatMinutesAndSeconds(ev.totalBufferMinutes)}</dd></div>
        <div><dt>Buffered margin</dt><dd>{ev.stale || ev.pessimisticMarginMinutes === undefined ?
          'Unavailable' : formatMinutesAndSeconds(ev.pessimisticMarginMinutes)}</dd></div>
      </dl>
      {!afterArrival && !departed && !ev.stale && ev.timeUntilDepartureMinutes !== undefined &&
        <p className="small">Until expected departure at check: {formatMinutesAndSeconds(ev.timeUntilDepartureMinutes)}</p>}
      {afterArrival && ev.availableMinutes !== undefined && !ev.stale && <p className="small">Original gap: {formatMinutesAndSeconds(ev.availableMinutes)}.
        {ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' && ' Your transfer progress is unknown.'}</p>}
    </section>
    <section className="panel details">
      <h2>Change at {stationName(j.interchangeStation)} <span>· {ev.dataLabel} · All times IST</span></h2>
      <div className="grid gap-5 sm:grid-cols-2">
        <Train name="First train" number={j.trainANumber} date={j.trainADate} point={ev.etaA}
          event="Arrival" age={ev.ageMinutesA} updated={ev.sourceUpdatedAtA} scheduled={ev.scheduledArrivalA} />
        <Train name="Connecting train" number={j.trainBNumber} date={j.trainBDate} point={ev.etdB}
          event="Departure" age={ev.ageMinutesB} updated={ev.sourceUpdatedAtB} scheduled={ev.scheduledDepartureB} />
      </div>
      <h3 className="flex items-center gap-2"><Info size={18} aria-hidden />Why this assessment?</h3>
      <p>{explanation}</p>
      {ev.reasons.includes('PLATFORM_CHANGED') && <p>A platform change was reported. Check the station board.</p>}
      <p className="small">{ev.dataLabel} · Evaluated {clock.format(Date.parse(ev.evaluatedAt))} IST</p>
    </section>
  </>;
}

const reasons: Record<string, string> = {
  INITIAL_BASELINE_SAFE: 'First assessment',
  STEADY_SAFE: 'No change in risk',
  AWAITING_SECOND_FRESH_CONFIRMATION: 'Waiting for another fresh update',
  WATCH_TWO_FRESH_CONFIRMATIONS: 'Watch confirmed by fresh updates',
  AT_RISK_TWO_FRESH_CONFIRMATIONS: 'Risk confirmed by fresh updates',
  CRITICAL_IMMEDIATE_ESCALATION: 'Urgent risk · no second update needed',
  CRITICAL_TIME_BASED_ESCALATION: 'Time is running out',
  CACHED_READ_NO_CONFIRMATION: 'Cached update cannot confirm an alert',
  AWAITING_RECOVERY_CONFIRMATION: 'Improvement needs confirmation',
  CONFIRMED_RECOVERY_TO_SAFE: 'Recovery confirmed',
  CRITICAL_REMINDER_SUPPRESSED_BY_ACK: 'Reminder withheld after acknowledgment',
};

export function RiskHistory({ check, mode }: { check: Check; mode: PublicJourneySummary['dataMode'] }) {
  const rows = check.transitions?.history;
  return <section className="panel risk-log">
    <h2>Risk history · {mode}</h2>
    <p className="small">Oldest first · An alert decision is not proof of delivery.</p>
    {check.transitionsError && <p className="error" role="alert">History unavailable. {check.transitionsError}</p>}
    {rows?.length === 0 && <p>Waiting for the first monitoring check.</p>}
    <ol>{rows?.map((row, i) => {
      const Icon = guidance[row.level][2];
      return <li key={row.evaluatedAt + i}>
        <time dateTime={row.evaluatedAt}>{clock.format(Date.parse(row.evaluatedAt))} IST</time>
        <strong className={row.level}><Icon size={16} aria-hidden />{row.level.replace('_', ' ')}</strong>
        <p>{row.stale ? 'Updates unreliable' : reasons[row.decisionReason] ??
          (row.decisionReason.endsWith('_SUPPRESSED_BY_ACK') ? 'Already acknowledged' : 'Assessment recorded')}</p>
        <p className="small">{row.dataLabel} · {row.notificationIntentStatus === 'FAILED' ? 'Alert request failed' :
          row.notificationIntentStatus === 'ALREADY_EXISTS' ? 'Alert already requested' :
          row.alertDecision === 'INTENT_TRIGGERED' ? 'Alert requested' : 'No alert requested'}</p>
      </li>;
    })}</ol>
  </section>;
}

export function Monitor({ journey, api, continuous, onActive }: {
  journey: PublicJourneySummary; api: ReturnType<typeof journeyApi>;
  continuous: boolean; onActive: (active: boolean) => void;
}) {
  const [check, setCheck] = useState<Check>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState<PublicJourneySummary['status']>();
  const [hidden, setHidden] = useState(document.hidden);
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
      if (snapshot.result) last.current = snapshot.result.evaluation.evaluatedAt;
      setCheck(snapshot);
      if (snapshot.terminal) {
        setClosed(snapshot.terminal);
        onActive(false);
      }
    }, undefined, last.current ? Date.parse(last.current) : -Infinity);
  }, [api, journey, continuous, refresh, hidden, busy, closed, onActive]);

  // A stop can land between polls. Read the final records once, never restart risk polling.
  useEffect(() => {
    if (!closed) return;
    const controller = new AbortController();
    void readRecords(api, journey, controller.signal).then(records => {
      if (!controller.signal.aborted) setCheck(previous => ({ ...previous, ...records,
        transitionsError: records.transitionsError, historyError: records.historyError }));
    });
    return () => controller.abort();
  }, [api, journey, closed]);

  const retry = () => { setCheck(undefined); setRefresh(n => n + 1); };
  const label = closed ? lifecycle[closed] : !continuous ?
    journey.dataMode === 'RECORDED' ? 'Reconstructed from observations, not live predictions' : 'Fixed demo · No live tracking'
    : check?.summary || check?.history ? journey.dataMode === 'SIMULATED' ?
      'Active · Checking every 4 seconds' : 'Active · Checking every minute' : 'Monitoring status unverified';

  return <div className="monitor mx-auto">
    <div className="flex items-center justify-between gap-4">
      <p className="small" role="status">{journey.dataMode} · {label}</p>
      {continuous && !closed && check?.result && <button disabled={busy} className="text-action" onClick={retry}>
        <RefreshCw size={16} aria-hidden /> Refresh</button>}
    </div>
    {continuous && !closed && journey.dataMode === 'SIMULATED' && <p className="small">
      Demo time advances about 15 minutes per update. After six checks the clock holds; the journey stays active.
      {check?.result && ' Last evaluation: ' + clock.format(Date.parse(check.result.evaluation.evaluatedAt)) + ' IST.'}
      {check?.stalled === false && ' Service responding.'}</p>}
    {!closed && check?.syncing && <p role="status">Updates arrived at different times. Refreshing the alert level…</p>}
    {!closed && check?.summaryError && <p role="alert">Journey summary unavailable. {check.summaryError}</p>}
    {continuous && check && !closed && check.stalled !== false &&
      <p role="alert" className="panel error">{check.stalled ? 'Monitoring has stalled.' : 'Monitoring service health unavailable.'} Check station updates before relying on cached times.</p>}
    {closed ? <>
      <section className="panel"><h2>{lifecycle[closed]}</h2><p>{journey.dataMode} · {closed}</p>
        <p>Monitoring has ended. No further automatic checks.</p></section>
      {closed === 'RESOLVED_MISSED_CONFIRMED' && check?.result && isConfirmedMiss(check.result.evaluation) &&
        <Assessment journey={journey} result={check.result} continuous />}
    </> :
      !check ? <p role="status" className="panel">Checking both trains…</p> :
      check.result && (!continuous || check.stalled === false || check.result.evaluation.level !== 'SAFE') ?
        <Assessment journey={journey} result={check.result} continuous={continuous} confirmed={check.confirmed} /> :
      <div className="panel">
        <h1>Check unavailable</h1><p role="alert" className="error">{check.riskError}</p>
        {last.current && <p>Last successful assessment: {clock.format(Date.parse(last.current))} IST</p>}
        <button disabled={busy} className="primary" onClick={retry}>Retry check</button>
      </div>}
    {continuous && <JourneyControls api={api} journey={journey} check={check} closed={!!closed}
      busy={busy} setBusy={setBusy} close={status => { setClosed(status); onActive(false); }} />}
    {continuous && check && <RiskHistory check={check} mode={journey.dataMode} />}
    {continuous && !closed && <p className="small">Reloading or closing this tab loses access to the controls. It does not stop monitoring.</p>}
    <a className="text-action" href="#setup">Back to setup</a>
  </div>;
}
