import { formatTelegramAlertText } from '../../../shared/engine/messages';
import { POLICY_CONFIG } from '../../../shared/engine/policyConfig';
import { eligible, policyTrace } from './policyTrace';
import type { AssessmentFrame } from './engine';
import type { Playback, playback } from './playback';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const time = (iso: string) => clock.format(Date.parse(iso));
const words = (code: string) => code.replaceAll('_', ' ');
const reasons: Record<string, string> = {
  INITIAL_BASELINE_SAFE: 'Initial check. No warning needed.',
  AWAITING_SECOND_FRESH_CONFIRMATION: 'Confirmation pending. Waiting for another fresh update.',
  CACHED_READ_NO_CONFIRMATION: 'Cached update. It cannot confirm a warning.',
  CACHED_READ_NO_RECOVERY: 'Cached update. It cannot confirm recovery.',
  AWAITING_RECOVERY_CONFIRMATION: 'Improvement seen. Waiting for fresh confirmation.',
  CRITICAL_IMMEDIATE_ESCALATION: 'Urgent risk. No second update needed.',
  CRITICAL_TIME_BASED_ESCALATION: 'Time is running out, even without a fresh update.',
  CRITICAL_REMINDER_SUPPRESSED_BY_ACK: 'Reminder suppressed because you tapped Got it.',
  CONFIRMED_RECOVERY_TO_SAFE: 'Fresh updates confirm recovery.',
  ENTERED_UNKNOWN_HIGH_RISK_OR_NEAR_INTERCHANGE: 'Unreliable data near the transfer or after high risk.',
  UNKNOWN_NOTICE_ALREADY_SENT: 'An uncertainty notice was already generated.',
  WATCH_CONFIRMED_WITH_AT_RISK_SECOND_TICK: 'Watch confirmed. Higher risk still needs confirmation.',
};
function explain(code: string) {
  if (code.endsWith('_COOLDOWN_ACTIVE')) return 'Repeat held during the ' + POLICY_CONFIG.cooldownMinutes + '-minute cooldown.';
  if (code.endsWith('_SUPPRESSED_BY_ACK') && !reasons[code]) return 'Already acknowledged for this episode.';
  return reasons[code] ?? words(code).toLowerCase();
}

export function decisions(state: Playback, frames: AssessmentFrame[]) {
  const previews = new Map<string, string>();
  const { scenario } = state;
  const { events, trace } = policyTrace(frames, {
    acknowledgeAfter: state.acknowledged,
    onNotice(event, reminderNumber) {
      const frame = frames.find(f => f.at === event.at)!;
      previews.set(event.at, formatTelegramAlertText({
        trainANumber: scenario.trainA.trainNumber, trainBNumber: scenario.trainB.trainNumber,
        interchangeStation: scenario.interchangeStation, requiredTransferMinutes: frame.requiredTransferMinutes,
        evaluation: frame.fogMode, alertKind: event.kind, reminderNumber, language: 'en',
      }));
    },
  });
  return trace.map(row => {
    const event = events.find(e => e.at === row.at);
    return { ...row, event, preview: previews.get(row.at),
      acknowledged: !!event && eligible(event) && state.acknowledged.includes(row.at),
      injected: state.duplicates.includes(row.at) ? 'Duplicate receipt' :
        state.frozenAt && row.at > state.frozenAt ? 'Frozen feed' : undefined };
  });
}

type Row = ReturnType<typeof decisions>[number];
function Decision({ row }: { row: Row }) {
  return <>
    <strong>{time(row.at)} IST · Risk: {words(row.risk)}</strong>
    <p>{row.event ? 'Notify · ' + words(row.event.kind) + ' · ' + words(row.event.level) :
      row.duplicate ? 'Duplicate notification blocked' : 'No notification'}</p>
    <p>{explain(row.reason)}</p>
    <p className="rp-caption">{row.injected && row.injected + ' · '}
      {row.fresh ? 'Fresh for confirmation' : 'No fresh confirmation'} · Confirmed level: {words(row.confirmed)}</p>
    {row.acknowledged && <p>Got it recorded after this check. Risk is unchanged.</p>}
  </>;
}

export function Reliability({ frames, state, dispatch }: {
  frames: AssessmentFrame[]; state: Playback; dispatch: (action: Parameters<typeof playback>[1]) => void;
}) {
  const rows = decisions(state, frames);
  const current = rows.at(-1)!;
  const closed = current.status !== 'ACTIVE';
  const next = state.steps[state.index + 1];
  const remaining = state.scenario.decisionCutoff ?
    Date.parse(state.scenario.decisionCutoff) - Date.parse(current.at) : Infinity;
  const canDuplicate = remaining > 0 && !closed && !state.frozenAt && !state.duplicates.includes(current.at) &&
    (!next || Date.parse(next) - Date.parse(current.at) > 60_000);
  return <section className="panel rp-lab" aria-labelledby="rp-lab">
    <h2 id="rp-lab" tabIndex={-1}>When should Fog Mode notify you?</h2>
    <p className="rp-caption">SIMULATED · Assumes instant dashboard receipt for reminders and recovery. Nothing is sent.</p>
    <p>Try “A tight interchange” with Luggage. Step through the checks and acknowledge an alert.</p>
    <div className="rp-reason" role="status"><Decision row={current} /></div>
    <div className="rp-lab-actions">
      <button className="rp-reset" disabled={!canDuplicate} onClick={() => dispatch({ type: 'duplicate' })}>Duplicate update</button>
      <button className="rp-reset" disabled={remaining < 16 * 60_000 || closed || !!state.frozenAt || frames.at(-1)?.fogMode.stale}
        onClick={() => dispatch({ type: 'freeze' })}>Stale feed</button>
      <button className="rp-reset" disabled={closed || !current.event || !eligible(current.event) || current.acknowledged}
        onClick={() => dispatch({ type: 'ack' })}>Got it</button>
      <button className="rp-reset" onClick={() => dispatch({ type: 'restart' })}>Reset</button>
    </div>
    <p className="rp-caption">Duplicate replays the same source data one minute later. Stale feed skips all new updates for 16 minutes.
      Got it acknowledges this alert, not your transfer. Reset clears the experiment.</p>
    <div className="rp-lab-actions">
      <button className="rp-reset" disabled={!state.index} onClick={() => dispatch({ type: 'seek', index: state.index - 1 })}>Previous check</button>
      <button className="rp-reset" disabled={!next || closed} onClick={() => dispatch({ type: 'seek', index: state.index + 1 })}>Next check</button>
    </div>
    {current.preview && <div className="rp-preview">
      <strong>SIMULATED · Notification preview · Not sent</strong>
      <p>{current.preview}</p>
    </div>}
    <h3>Alert decisions · Latest first</h3>
    <p className="rp-caption">Select a check to revisit its decision. Going back discards later interactions.</p>
    <ol>{rows.map((row, index) => <li key={row.at}>
      <button aria-current={row === current ? 'step' : undefined} onClick={() => dispatch({ type: 'seek', index })}>
        <Decision row={row} />
      </button>
    </li>).reverse()}</ol>
  </section>;
}
