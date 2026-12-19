import { Clock3, Info, ShieldAlert } from 'lucide-react';
import type { RiskEvaluation, RiskLevel } from '../../shared/types';
import { formatMinutesAndSeconds as duration } from '../../shared/engine/messages';
import { DataChip } from './components';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export const IMMEDIATE_ADVICE: Record<RiskLevel, string> = {
  SAFE: 'Keep checking for changes before you transfer.',
  WATCH: 'Check departure updates and confirm your platform.',
  AT_RISK: 'Check your platform now and ask station staff about backup options.',
  CRITICAL: 'Confirm departure with station staff now and check backup trains.',
  MISSED: 'Ask station staff about the next available service.',
  UNKNOWN: 'Confirm both trains on the official station board or with station staff.',
};

export interface VerdictPresentation {
  tone: RiskLevel;
  headline?: string;
  advice: string;
  qualifySafe: boolean;
}

export function verdictPresentation(ev: RiskEvaluation, required?: number): VerdictPresentation {
  if (ev.stale) {
    return { tone: 'UNKNOWN', headline: 'Updates unreliable', advice: IMMEDIATE_ADVICE.UNKNOWN, qualifySafe: false };
  }
  if (ev.transferState === 'CONNECTING_DEPARTED') {
    return ev.level === 'MISSED'
      ? { tone: 'MISSED', advice: IMMEDIATE_ADVICE.MISSED, qualifySafe: false }
      : {
          tone: 'UNKNOWN',
          headline: 'Departure observed · boarding unknown',
          advice: IMMEDIATE_ADVICE.UNKNOWN,
          qualifySafe: false,
        };
  }
  if (ev.level === 'UNKNOWN') {
    if (ev.reasons.includes('DEPARTURE_DUE_UNCONFIRMED')) {
      return {
        tone: 'UNKNOWN',
        headline: 'Expected departure passed · unconfirmed',
        advice: 'Expected departure time has passed without confirmation. Check the official station board or ask station staff.',
        qualifySafe: false,
      };
    }
    return { tone: 'UNKNOWN', advice: IMMEDIATE_ADVICE.UNKNOWN, qualifySafe: false };
  }
  if (ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' && ev.level === 'SAFE') {
    const rem = ev.timeUntilDepartureMinutes;
    if (rem !== undefined && Number.isFinite(rem) && rem <= 0) {
      return {
        tone: 'UNKNOWN',
        headline: 'Expected departure time passed',
        advice: 'Your transfer progress is unknown. Check the official station board or ask station staff now.',
        qualifySafe: true,
      };
    }
    // Align with backend explanation caution window (30 min) while also respecting longer profiles.
    const cautionWindowMinutes = Math.max(required ?? 0, 30);
    if (rem !== undefined && Number.isFinite(rem) && rem < cautionWindowMinutes) {
      return {
        tone: 'WATCH',
        headline: 'Departure approaching',
        advice: 'Your transfer progress is unknown. Check your platform and connecting train status now.',
        qualifySafe: true,
      };
    }
    return {
      tone: 'UNKNOWN',
      headline: 'Transfer progress unknown',
      advice: 'Your transfer progress is unknown. Check your platform and departure updates.',
      qualifySafe: true,
    };
  }
  return { tone: ev.level, advice: IMMEDIATE_ADVICE[ev.level], qualifySafe: false };
}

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
  const now = Date.parse(ev.projectedAt ?? ev.evaluatedAt);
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
  const heading = (
    <div className="aw-header">
      <div className="section-title">
        <Clock3 size={20} aria-hidden />
        <h2>Action window</h2>
      </div>
      <DataChip mode={ev.dataLabel} compact />
    </div>
  );

  if (w.phase === 'departed') {
    return (
      <section className="panel action-window" aria-label="Action window">
        {heading}
        <p className="m-0">
          {ev.missedCertainty === 'CONFIRMED'
            ? 'Departure before arrival is confirmed by observed train times.'
            : ev.missedCertainty === 'ESTIMATED'
              ? 'Departure was observed. The missed connection is still an estimate.'
              : 'Departure was observed. Boarding is unknown.'}{' '}
          {ev.level === 'UNKNOWN' ? IMMEDIATE_ADVICE.UNKNOWN : IMMEDIATE_ADVICE.MISSED}
        </p>
      </section>
    );
  }

  if (w.phase === 'recorded' || w.phase === 'complete') {
    return (
      <section className="panel action-window" aria-label="Action window">
        {heading}
        <p className="m-0">
          {w.phase === 'recorded'
            ? 'Historical reconstruction, not a current travel plan.'
            : 'Transfer confirmed. Check station announcements for departure updates.'}
        </p>
        {w.phase === 'recorded' && ev.availableMinutes !== undefined && (
          <div className="aw-metrics mt-3 mb-0">
            <div className="aw-metric">
              <span>Recorded gap</span>
              <b className="tabular">{duration(ev.availableMinutes)}</b>
            </div>
            <div className="aw-metric">
              <span>Transfer needed</span>
              <b className="tabular">{duration(required)}</b>
            </div>
          </div>
        )}
      </section>
    );
  }

  if (w.phase === 'unknown' || w.phase === 'elapsed') {
    return (
      <section className="panel action-window" aria-label="Action window">
        {heading}
        <div className="banner-alert banner-info">
          <ShieldAlert size={18} aria-hidden />
          <div>
            <p className="m-0">
              {w.phase === 'elapsed'
                ? 'An estimated train time has passed without confirmation.'
                : ev.reasons.includes('DEPARTURE_DUE_UNCONFIRMED')
                  ? 'Expected departure time has passed without confirmation.'
                  : 'No reliable planning time is available.'}{' '}
              {IMMEDIATE_ADVICE.UNKNOWN}
            </p>
            <p className="mt-1 mb-0 text-sm font-semibold">Time needed: {duration(required)}</p>
          </div>
        </div>
      </section>
    );
  }

  const total = required + w.buffer;
  const scale = Math.max(total, w.gap, 1);
  const width = (value: number) => ({ width: Math.max(0, value) / scale * 100 + '%' });
  const passed = w.latest !== undefined && w.latest < w.now;

  const presentation = verdictPresentation(ev, required);

  return (
    <section className="panel action-window" aria-label="Action window">
      {heading}
      <p className="aw-advice">{presentation.advice}</p>

      {w.latest !== undefined ? (
        <div className={`aw-deadline-card${passed ? ' passed' : ''}`}>
          <div className="aw-deadline-label">Estimated latest arrival for a buffered transfer</div>
          <div className="aw-deadline-time tabular">{clock.format(w.latest)} IST</div>
          {passed && <p className="aw-deadline-note font-semibold text-red-800">That planning time had already passed at this check.</p>}
          <p className="aw-deadline-note">
            Expected arrival is{' '}
            {w.buffered === 0
              ? 'right at this estimate, with no spare time'
              : duration(Math.abs(w.buffered)) + (w.buffered < 0 ? ' later than this estimate' : ' earlier than this estimate')}
            .
          </p>
          <span className="aw-disclaimer">
            <Info size={14} aria-hidden />
            This is a planning estimate, not a boarding deadline.
          </span>
        </div>
      ) : (
        <div className="aw-deadline-card">
          <div className="aw-deadline-label">Until expected departure at check</div>
          <div className="aw-deadline-time tabular">{duration(w.remaining)}</div>
          <p className="aw-deadline-note">
            Original gap: {duration(w.gap)}. Your transfer progress is unknown. Refer to the remaining time above, not the original gap.
          </p>
        </div>
      )}

      <div className="aw-metrics">
        <div className="aw-metric">
          <span>{w.phase === 'arrived' ? 'Original gap' : 'Available transfer'}</span>
          <b className="tabular">{w.gap < 0 ? '−' + duration(-w.gap) : duration(w.gap)}</b>
        </div>
        <div className="aw-metric">
          <span>Required transfer</span>
          <b className="tabular">{duration(required)}</b>
        </div>
        <div className="aw-metric">
          <span>Uncertainty buffer</span>
          <b className="tabular">{duration(w.buffer)}</b>
        </div>
        <div className={`aw-metric${w.buffered < 0 ? ' negative' : w.phase === 'arrived' ? '' : ' positive'}`}>
          <span>
            {w.phase === 'arrived'
              ? w.buffered >= 0 ? 'Original gap margin' : 'Original shortfall'
              : w.buffered >= 0 ? 'Remaining margin' : 'Insufficient margin'}
          </span>
          <b className="tabular">{margin(w.buffered)}</b>
        </div>
      </div>

      <details className="aw-details">
        <summary>Gap breakdown &amp; calculation details</summary>
        <div className="aw-bars">
          <div className="aw-bar-row">
            <p>
              <span>{w.phase === 'arrived' ? 'Original' : 'Expected'} transfer gap</span>
              <span className="tabular">{w.gap < 0 ? 'Departure precedes arrival by ' + duration(-w.gap) : duration(w.gap)}</span>
            </p>
            <div className="aw-track" aria-hidden="true">
              <span className="aw-seg-gap" style={width(w.gap)} />
            </div>
          </div>
          <div className="aw-bar-row">
            <p>
              <span>Transfer {duration(required)} + uncertainty buffer {duration(w.buffer)}</span>
              <span className="tabular">{duration(total)} needed</span>
            </p>
            <div className="aw-track" aria-hidden="true">
              <span className="aw-seg-req" style={width(required)} />
              <span className="aw-seg-buf" style={width(w.buffer)} />
            </div>
          </div>
          <div className="aw-legend" aria-hidden="true">
            <span className="aw-legend-item">
              <span className="aw-swatch aw-seg-gap" />
              {w.phase === 'arrived' ? 'Original gap' : 'Available gap'}
            </span>
            <span className="aw-legend-item"><span className="aw-swatch aw-seg-req" />Required transfer</span>
            <span className="aw-legend-item"><span className="aw-swatch aw-seg-buf" />Uncertainty buffer</span>
          </div>
        </div>

        <p className="aw-meta tabular">
          {w.phase === 'arrived' ? 'Observed' : 'Expected'} arrival {clock.format(w.arrival)} · Expected departure {clock.format(w.departure)} IST ·{' '}
          Until expected departure at check: <b>{duration(w.remaining)}</b> ·{' '}
          {w.phase === 'arrived' ? 'Original gap margins only · Raw ' : 'Raw margin '}<b>{margin(w.raw)}</b> · Buffered <b>{margin(w.buffered)}</b>
        </p>
      </details>
    </section>
  );
}
