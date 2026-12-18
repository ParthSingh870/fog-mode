import type { RiskEvaluation, RiskLevel } from '../../shared/types';
import { formatMinutesAndSeconds as duration } from '../../shared/engine/messages';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const advice: Record<RiskLevel, string> = {
  SAFE: 'Keep checking for changes before you transfer.',
  WATCH: 'Check departure updates and confirm your platform.',
  AT_RISK: 'Check your platform now and ask station staff about backup options.',
  CRITICAL: 'Confirm departure with station staff now and check backup trains.',
  MISSED: 'Ask station staff about the next available service.',
  UNKNOWN: 'Confirm both trains on the official station board or with station staff.',
};

// Consistency checks only. The evaluator owns both margins, the buffer and risk.
export function actionWindow(ev: RiskEvaluation, required: number) {
  if (ev.stale) return { phase: 'unknown' } as const;
  if (ev.transferState === 'CONNECTING_DEPARTED' || ev.level === 'MISSED')
    return { phase: 'departed' } as const;
  if (ev.level === 'UNKNOWN') return { phase: 'unknown' } as const;
  if (ev.dataLabel === 'RECORDED') return { phase: 'recorded' } as const;
  if (ev.transferState === 'TRANSFER_CONFIRMED') return { phase: 'complete' } as const;
  const { etaA, etdB, totalBufferMinutes: buffer, marginMinutes: raw,
    pessimisticMarginMinutes: buffered, timeUntilDepartureMinutes: remaining } = ev;
  const gap = ev.connectionGapMinutes ?? ev.availableMinutes;
  const arrived = ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN';
  const now = Date.parse(ev.evaluatedAt);
  if (!etaA || !etdB || (!arrived && ev.transferState !== 'BEFORE_ARRIVAL') ||
      etaA.provenance === 'scheduled' || !['derived', 'predicted'].includes(etdB.provenance) ||
      arrived !== (etaA.provenance === 'observed') ||
      gap === undefined || raw === undefined || buffered === undefined || buffer === undefined ||
      remaining === undefined || buffer < 0 || !Number.isInteger(required) || required <= 0 ||
      ![gap, raw, buffered, buffer, remaining, now].every(Number.isFinite))
    return { phase: 'unknown' } as const;
  const arrival = Date.parse(etaA.at);
  const departure = Date.parse(etdB.at);
  const consistent = (minutes: number, ms: number) => Math.abs(minutes * 60_000 - ms) < 1;
  if (!consistent(gap, departure - arrival) ||
      (ev.availableMinutes !== undefined && !consistent(ev.availableMinutes, departure - arrival)) ||
      !consistent(remaining, departure - now) ||
      !consistent(raw + required, departure - arrival) ||
      !consistent(buffered + buffer, raw * 60_000) || (arrived && arrival > now))
    return { phase: 'unknown' } as const;
  if (remaining <= 0 || (!arrived && arrival < now)) return { phase: 'elapsed' } as const;
  return { phase: arrived ? 'arrived' : 'before', arrival, departure, remaining, gap, raw, buffered, buffer, now,
    latest: arrived ? undefined : departure - (required + buffer) * 60_000 } as const;
}

function margin(minutes: number) {
  if (minutes === 0) return '0 min';
  return (minutes > 0 ? '+' : '−') + (Math.abs(minutes) < 1 / 60 ? '<1 s' : duration(Math.abs(minutes)));
}

export function ActionWindow({ evaluation: ev, required }: { evaluation: RiskEvaluation; required: number }) {
  const w = actionWindow(ev, required);
  const heading = <h2>Action window <span>· {ev.dataLabel}</span></h2>;
  if (w.phase === 'departed') return <section className="panel action-window">
    {heading}<p>{ev.missedCertainty === 'CONFIRMED' ? 'Departure before arrival is confirmed by observed train times.' :
      ev.missedCertainty === 'ESTIMATED' ? 'Departure was observed. The missed connection is still an estimate.' :
        'Departure was observed. Boarding is unknown.'} {ev.level === 'UNKNOWN' ? advice.UNKNOWN : advice.MISSED}</p>
  </section>;
  if (w.phase === 'recorded' || w.phase === 'complete') return <section className="panel action-window">
    {heading}<p>{w.phase === 'recorded' ? 'Historical reconstruction, not a current travel plan.' :
      'Transfer confirmed. Check station announcements for departure updates.'}</p>
    {w.phase === 'recorded' && ev.availableMinutes !== undefined &&
      <p>Recorded gap: {duration(ev.availableMinutes)} · Transfer needed: {duration(required)}</p>}
  </section>;
  if (w.phase === 'unknown' || w.phase === 'elapsed') return <section className="panel action-window">
    {heading}<p>{w.phase === 'elapsed' ? 'An estimated train time has passed without confirmation.' :
      'No reliable planning time is available.'} {advice.UNKNOWN}</p>
    <p>Time needed: {duration(required)}</p>
  </section>;
  const total = required + w.buffer;
  const scale = Math.max(total, w.gap);
  const width = (value: number) => ({ width: Math.max(0, value) / scale * 100 + '%' });
  return <section className="panel action-window">
    {heading}
    <p><strong>{advice[ev.level]}</strong></p>
    {w.latest !== undefined ? <>
      <p>Estimated latest arrival for a buffered transfer: <b>{clock.format(w.latest)} IST</b>.</p>
      {w.latest < w.now && <p>That planning time had already passed at this check.</p>}
      <p>Expected arrival is {w.buffered === 0 ? 'right at this estimate, with no spare time' :
        duration(Math.abs(w.buffered)) + (w.buffered < 0 ? ' later than this estimate' : ' earlier than this estimate')}.
        {' '}This is a planning estimate, not a boarding deadline.</p>
    </> : <p>Original gap: {duration(w.gap)}. Your transfer progress is unknown. Use the remaining time below.</p>}
    <p className="aw-meta">{w.phase === 'arrived' ? 'Observed' : 'Expected'} arrival {clock.format(w.arrival)} ·
      Expected departure {clock.format(w.departure)} IST</p>
    <p>Until expected departure at check: <b>{duration(w.remaining)}</b></p>
    <div className="aw-bars">
      <p>{w.phase === 'arrived' ? 'Original' : 'Expected'} transfer gap · {w.gap < 0 ?
        'Departure precedes arrival by ' + duration(-w.gap) : duration(w.gap)}</p>
      <div aria-hidden="true"><span style={width(w.gap)} /></div>
      <p>Transfer {duration(required)} + uncertainty buffer {duration(w.buffer)} = {duration(total)}</p>
      <div aria-hidden="true"><span style={width(required)} /><span style={width(w.buffer)} /></div>
    </div>
    <p>{w.phase === 'arrived' && 'Original gap only · '}Raw margin <b>{margin(w.raw)}</b> · Buffered margin <b>{margin(w.buffered)}</b></p>
  </section>;
}
