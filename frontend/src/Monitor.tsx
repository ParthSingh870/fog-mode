import { useEffect, useState } from 'react';
import {
  CircleCheck, CircleHelp, Clock3, Info, RefreshCw, TrainFront, TriangleAlert, type LucideIcon,
} from 'lucide-react';
import type { RiskLevel, TimePoint } from '../../shared/types';
import { formatMinutesAndSeconds } from '../../shared/engine/messages';
import { describeError, isConfirmedMiss, type journeyApi, type JourneyRiskResult, type PublicJourneySummary } from './api';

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

function Train({ name, number, date, point, age, event }: {
  name: string; number: string; date: string; point?: TimePoint; age?: number; event: string;
}) {
  return <div className="train">
    <div className="flex items-center gap-2">
      <TrainFront size={20} aria-hidden /><h3>{name} · {number}</h3>
    </div>
    <p>Starts {date}</p>
    <strong>{event}: {point ? clock.format(Date.parse(point.at)) : 'Unavailable'}</strong>
    <p>{point ? point.provenance.charAt(0).toUpperCase() + point.provenance.slice(1) + ' · ' : ''}
      Update age at check: {age === undefined ? 'unknown' : formatMinutesAndSeconds(age)}</p>
  </div>;
}

export function Assessment({ journey: j, result }: {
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
      ? 'No complete simulation for these details. Use Reset demo in Setup to restore the example.'
      : result.explanation.en.replace(/^\[(LIVE|SIMULATED|RECORDED)\]\s*/, '');
  return <>
    <section className={'panel verdict ' + ev.level} role="status">
      <div className="flex items-center gap-3"><Icon size={30} aria-hidden />
        <h1>{ev.stale ? 'Updates unreliable' :
          ev.level === 'MISSED' && !isConfirmedMiss(ev) ? 'Connection may be missed' : title}</h1>
      </div>
      <p>{action}</p>
      <dl className="grid grid-cols-2 gap-4">
        <div><dt>{afterArrival ? 'Until expected departure' : 'Transfer window'}</dt>
          <dd>{departed ? 'Departed' : minutes === undefined || ev.stale ? 'Unavailable' :
            afterArrival && minutes <= 0 ? 'Time passed' : formatMinutesAndSeconds(minutes)}</dd></div>
        <div><dt>Time needed</dt><dd>{j.requiredTransferMinutes} min</dd></div>
      </dl>
      {afterArrival && ev.availableMinutes !== undefined && !ev.stale && <p className="small">Original gap: {formatMinutesAndSeconds(ev.availableMinutes)}.
        {ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' && ' Your transfer progress is unknown.'}</p>}
    </section>
    <section className="panel details">
      <h2>Change at {j.interchangeStation} <span>· All times IST</span></h2>
      <div className="grid gap-5 sm:grid-cols-2">
        <Train name="First train" number={j.trainANumber} date={j.trainADate} point={ev.etaA}
          event="Arrival" age={ev.ageMinutesA} />
        <Train name="Connecting train" number={j.trainBNumber} date={j.trainBDate} point={ev.etdB}
          event="Departure" age={ev.ageMinutesB} />
      </div>
      <h3 className="flex items-center gap-2"><Info size={18} aria-hidden />Why this assessment?</h3>
      <p>{explanation}</p>
      {ev.reasons.includes('PLATFORM_CHANGED') && <p>A platform change was reported. Check the station board.</p>}
      <p className="small">{ev.dataLabel} · Evaluated {clock.format(Date.parse(ev.evaluatedAt))} IST</p>
    </section>
  </>;
}

type State = { result: JourneyRiskResult } | { error: string } | null;

export function Monitor({ journey, api }: {
  journey: PublicJourneySummary; api: ReturnType<typeof journeyApi>;
}) {
  const [state, setState] = useState<State>(null);
  const [refresh, setRefresh] = useState(0);
  const live = journey.dataMode === 'LIVE';

  useEffect(() => {
    let timer: number | undefined;
    let current: AbortController | undefined;
    function cancel() {
      window.clearTimeout(timer);
      current?.abort();
    }
    async function load() {
      cancel();
      setState(null);
      if (live && document.hidden) return;
      const controller = new AbortController();
      current = controller;
      try {
        const result = await api.risk(journey, controller.signal);
        if (controller.signal.aborted) return;
        setState({ result });
        // Cache reads only. Do not drive the worker or poll a fixed demonstration.
        if (live && !isConfirmedMiss(result.evaluation)) timer = window.setTimeout(load, 60_000);
      } catch (error) {
        if (!controller.signal.aborted) setState({ error: describeError(error) });
      }
    }
    void load();
    if (live) document.addEventListener('visibilitychange', load);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', load);
    };
  }, [journey, api, refresh]);

  return <div className="monitor mx-auto">
    <div className="flex items-center justify-between gap-4">
      <p className="small">{journey.dataMode} · {live
        ? state && 'error' in state ? 'Checks paused' : 'Journey created · Cached updates'
        : journey.dataMode === 'RECORDED' ? 'Reconstructed from observations, not live predictions' : 'Fixed demo · No live tracking'}</p>
      {live && state && 'result' in state && <button className="text-action" onClick={() => setRefresh(n => n + 1)}>
        <RefreshCw size={16} aria-hidden /> Refresh</button>}
    </div>
    {!state ? <p role="status" className="panel">Checking both trains…</p> :
      'error' in state ? <div className="panel">
        <h1>Check unavailable</h1><p role="alert" className="error">{state.error}</p>
        <button className="primary" onClick={() => setRefresh(n => n + 1)}>Retry check</button>
      </div> : <Assessment journey={journey} result={state.result} />}
    <a className="text-action" href="#setup">Back to setup</a>
  </div>;
}
