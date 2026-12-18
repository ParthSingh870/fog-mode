import { useEffect, useRef, useState } from 'react';
import { TrainFront } from 'lucide-react';
import type { JourneyStatus, RiskEvaluation } from '../../shared/types';
import { describeError, type journeyApi, type PublicJourneySummary } from './api';
import { searchEligible, superseded, type Alternatives } from './alternatives';
import { DataChip, RiskBadge } from './components';
import { stationName } from './journey';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const when = (value: string) => clock.format(Date.parse(value)) + ' IST';
const destinationHelp = 'A destination is needed to find onward trains. Start a new journey in Setup with a destination. Stop any active journey first.';
const unavailable = {
  NO_DESTINATION: destinationHelp,
  NOT_ELIGIBLE: 'Search is no longer available for this journey. Ask station staff about onward travel.',
  NO_TRAINS_FOUND: 'No trains found in the dates checked. Confirm other departures at the station.',
  NO_FEASIBLE_OPTIONS: 'Trains were found, but none met the timing or running-information requirements. Ask station staff for help.',
  BUDGET_PROTECTED: 'Search paused to protect the railway data allowance. Check official schedules instead.',
  UPSTREAM_UNAVAILABLE: 'We could not verify train times. Check official schedules or try again later.',
};

export function Results({ result: r }: { result: Alternatives }) {
  const b = r.basis;
  return <div className="backup-results">
    <p className="small tabular">Evaluated {when(r.evaluatedAt)}
      {r.fetchedAt && <> · Route data retrieved {when(r.fetchedAt)} (cache age at check: {r.cacheAgeSeconds} s).
        This is not a railway update time.</>}</p>
    {r.partialCoverage && <p className="banner-alert">Partial search only.
      {r.unsearchedDates?.length ? ' Not checked: ' + r.unsearchedDates.join(', ') + ' (IST).' : ' Next-day coverage is incomplete.'}
      {' '}Check official schedules for other dates.</p>}
    {r.availability !== 'OK' ? <p role="status">{
      r.reasonCode === 'TERMINAL_WINDOW_EXPIRED' ? 'The 180-minute window after closure has ended. Check onward services at the station.' :
      r.refreshCooldownActive || r.reasonCode === 'REFRESH_COOLDOWN_ACTIVE' ? 'Recent search. Please wait before checking again.' :
      r.reasonCode === 'REFRESH_IN_PROGRESS' ? 'Another lookup is in progress. Try again shortly.' :
      r.reasonCode === 'STALE_DATA' ? 'Incoming times are stale. Wait for a fresh update or ask station staff.' :
      unavailable[r.availability]}</p> : b && <>
      <p role="status"><strong>{r.alternatives.length} options shown · {b.requiredTransferMinutes} min transfer</strong><br />
        {b.anchor === 'NOW' ? 'Full transfer allowance from search time' :
          b.anchorProvenance === 'observed' ? 'Based on observed arrival' : 'Based on expected arrival'} · {when(b.anchorAt)}.
        {' '}These tiers describe backup transfers, not your current connection.</p>
      <p className="small">Higher safety tiers come first, then earlier known destination arrivals and departures. Spare time includes the uncertainty buffer.</p>
      <p className="backup-disclaimer"><strong>{r.seatDisclaimer}</strong> Confirm the platform and departure before changing plans.</p>
      <ol>{r.alternatives.map(o => <li key={o.rank}>
        <div className="backup-head">
          <h3>#{o.rank} · {o.trainNumber}{o.trainName && ' · ' + o.trainName}</h3>
          <RiskBadge level={o.marginTier} size="sm" suffix="transfer" />
        </div>
        <div className="backup-times tabular">
          <div>Board at {b.fromStation} · {o.provenance}<strong>{when(o.departureAt)}</strong></div>
          <div>Arrive at {b.toStation}{o.arrivalAtDestination && ' · ' + (o.arrivalProvenance ?? 'source unknown')}
            <strong>{o.arrivalAtDestination ? when(o.arrivalAtDestination) : 'Time unavailable'}</strong></div>
        </div>
        <p><strong>{o.pessimisticMarginMinutes < 0
          ? Math.abs(o.pessimisticMarginMinutes) + ' min short after buffer'
          : o.pessimisticMarginMinutes + ' min spare after buffer'}</strong> · {o.bufferMinutes} min buffer</p>
        {o.provenance === 'scheduled' && <p className="backup-caution">Timetable only. Running time is unverified, even with a SAFE margin.</p>}
        <p className="small">{o.explanation.en}</p>
      </li>)}</ol>
    </>}
  </div>;
}

interface Props {
  journey: PublicJourneySummary;
  api: ReturnType<typeof journeyApi>;
  evaluation?: RiskEvaluation;
  status: JourneyStatus;
  busy: boolean;
}

export function AlternativesPanel(props: Props) {
  const { journey, status, evaluation } = props;
  if (journey.dataMode === 'RECORDED' || !searchEligible(status, evaluation)) return null;
  return <Search key={journey.journeyId + ':' + status} {...props} />;
}

function Search({ api, journey, status, evaluation, busy }: Props) {
  const [result, setResult] = useState<Alternatives>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [cooling, setCooling] = useState(() => api.refreshDelay(journey) > 0);
  const [expired, setExpired] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!cooling) return;
    const timer = setTimeout(() => setCooling(false), Math.ceil(api.refreshDelay(journey)));
    return () => clearTimeout(timer);
  }, [api, journey, cooling]);
  useEffect(() => {
    if (!result?.basis || journey.dataMode !== 'LIVE') return;
    const untilDeparture = Math.min(...result.alternatives.map(o => Date.parse(o.departureAt) - Date.parse(result.evaluatedAt)));
    const timer = setTimeout(() => setExpired(true), Math.min(untilDeparture, Math.max(0, 600 - (result.cacheAgeSeconds ?? 0)) * 1000));
    return () => clearTimeout(timer);
  }, [result, journey]);

  async function search() {
    if (active.current || busy || cooling) return;
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setError('');
    setResult(undefined);
    setExpired(false);
    try {
      const response = await api.alternatives(journey, controller.signal);
      if (!controller.signal.aborted) setResult(response);
    } catch (err) {
      if (!controller.signal.aborted) setError(describeError(err));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) {
        setLoading(false);
        setCooling(api.refreshDelay(journey) > 0);
      }
    }
  }
  const unsupported = journey.dataMode === 'SIMULATED' &&
    (journey.interchangeStation !== 'PNBE' || journey.destinationStation !== 'NDLS');
  const stale = result?.basis && (expired || superseded(result, evaluation));
  const done = result?.availability === 'NOT_ELIGIBLE' || result?.availability === 'NO_DESTINATION';
  return <section className="panel backup" aria-label="Alternative trains">
    <div className="backup-head">
      <div className="section-title"><TrainFront size={20} aria-hidden /><h2>Alternative trains</h2></div>
      <DataChip mode={journey.dataMode} compact />
    </div>
    {!journey.destinationStation || unsupported ? <p>{!journey.destinationStation ? destinationHelp :
      'This simulation has alternatives only from Patna Junction (PNBE) to New Delhi (NDLS). Start a new demo with Reset demo.'}
      {' '}<a className="text-action" href="#setup">Go to Setup</a></p> : <>
      <p>{stationName(journey.interchangeStation)} → {stationName(journey.destinationStation)}</p>
      <p className="small">{status !== 'ACTIVE' ? 'Search is available for up to 180 minutes after missed-connection closure. Monitoring stays closed.' :
        'Check backup options without changing your journey. This does not mean you missed your train.'}
        {journey.dataMode === 'LIVE' && ' Route data may be reused for 10 minutes.'}</p>
      {!done && <button className="primary" type="button" disabled={loading || cooling || busy} onClick={search}>
        {loading ? 'Checking alternatives…' : result || error ? 'Refresh alternatives' : 'View alternative trains'}
      </button>}
      {cooling && !done && <p className="small" role="status">Refresh paused for one minute. No automatic retries.</p>}
      {loading && <p role="status">Checking departures and transfer times…</p>}
      {error && <p role="alert" className="error">Search not completed. {error}</p>}
      {stale ? <p role="status">The last search is out of date. Refresh to check the latest transfer times.</p> :
        result && <Results result={result} />}
    </>}
  </section>;
}
