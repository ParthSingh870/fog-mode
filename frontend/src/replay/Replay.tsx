import { useEffect, useReducer, useState } from 'react';
import {
  ArrowRight, History, Pause, Play, RotateCcw, ShieldCheck, Sparkles, TrainFront,
} from 'lucide-react';
import { PROFILE_MINUTES, type ProfilePreset, type TimePoint } from '../../../shared/types';
import { formatMinutesAndSeconds } from '../../../shared/engine';
import type { AssessmentFrame, Passenger, Scenario } from './engine';
import { playback, start, visibleFrames, visibleOutcome } from './playback';
import { Reliability } from './Reliability';
import { ActionWindow } from '../ActionWindow';
import { DataChip, RiskBadge } from '../components';

const stories: Record<string, [string, string]> = {
  patna: ['Featured · Patna Junction', 'The incoming train is late. Should you change plans? Watch what the connecting train reports.'],
  recovery: ['The connecting train', 'Does the timetable tell the whole story? Follow both trains and compare.'],
  'both-delayed': ['Two moving estimates', 'See how the gap changes when both trains report new times.'],
  'first-delayed': ['Incoming train delay', 'Watch the transfer window as your arrival estimate changes.'],
  profiles: ['Travelling with luggage', 'Try different transfer times at the same replay step.'],
  stale: ['A gap in updates', 'Watch the age of each update as the replay clock advances.'],
  infeasible: ['A tight interchange', 'After arrival, compare the original gap with the time still left.'],
};
const profiles = {
  normal: 'Standard', luggage: 'Luggage', family: 'Family', senior: 'Senior', extra_mobility: 'Mobility',
};
const time = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const date = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
});
const hm = (iso?: string) => iso ? time.format(Date.parse(iso)) : 'Unavailable';
const duration = (value?: number) => value === undefined ? 'Unavailable' : formatMinutesAndSeconds(value);

function Train({ number, event, point, age }: {
  number: string; event: string; point?: TimePoint; age?: number;
}) {
  return (
    <div className="rp-train">
      <TrainFront aria-hidden size={20} />
      <div>
        <strong>{number} · {event}</strong>
        <p>{point?.provenance ?? 'unavailable'} · {age === undefined ? 'age unknown' : duration(age) + ' old'}</p>
      </div>
      <b className="tabular">{hm(point?.at)}</b>
    </div>
  );
}

function ComparisonCard({ frame, naive }: { frame: AssessmentFrame; naive: boolean }) {
  const ev = frame.fogMode;
  const result = naive ? frame.baseline : ev;
  const margin = result?.marginMinutes;
  const Icon = naive ? History : ShieldCheck;
  return (
    <section className={'panel rp-card ' + (naive ? 'rp-naive' : 'rp-fog')}>
      <div className="rp-card-head">
        <div>
          <h2><Icon size={20} aria-hidden />{naive ? 'Naive tracker' : 'Fog Mode'}</h2>
          <p className="rp-card-sub">{naive ? 'First train only' : 'Both trains + freshness'}</p>
        </div>
      </div>
      <RiskBadge level={result?.level} size="lg" suffix={naive && ev.stale ? 'Stale baseline only' : undefined} />
      <dl>
        <div>
          <dt>{naive ? 'Scheduled departure' : 'Latest departure'}</dt>
          <dd className="tabular">{hm(naive ? ev.scheduledDepartureB : ev.etdB?.at)}</dd>
        </div>
        <div>
          <dt>Transfer gap</dt>
          <dd className="tabular">{duration(result?.availableMinutes)}</dd>
        </div>
        <div>
          <dt>Time needed</dt>
          <dd className="tabular">{duration(frame.requiredTransferMinutes)}</dd>
        </div>
        <div>
          <dt>Raw margin</dt>
          <dd className={margin === undefined ? 'tabular' : margin >= 0 ? 'tabular rp-margin-pos' : 'tabular rp-margin-neg'}>
            {margin !== undefined && margin > 0 ? '+' : ''}{duration(margin)}
          </dd>
        </div>
      </dl>
      {ev.stale && (
        <p className="rp-warning">
          {naive ? 'Ignores stale updates. Do not rely on this.' : 'Updates are too old to assess.'}
        </p>
      )}
    </section>
  );
}

export function Comparison({ frames, station, seek }: {
  frames: AssessmentFrame[]; station: string; seek: (index: number) => void;
}) {
  const current = frames.at(-1)!;
  const ev = current.fogMode;
  const changed = ev.scheduledDepartureB && ev.etdB &&
    Date.parse(ev.scheduledDepartureB) !== Date.parse(ev.etdB.at);
  const arrived = ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN';
  return <>
    <div className="rp-pair" aria-live="polite" aria-atomic="true">
      <ComparisonCard frame={current} naive />
      <ComparisonCard frame={current} naive={false} />
    </div>

    <section className="rp-reason" aria-label="Comparison explanation">
      <h2>
        {ev.stale
          ? 'The clock moved on, but the updates didn’t'
          : changed
            ? 'The timetable and the latest estimate differ'
            : 'What changes the assessment?'}
      </h2>
      {arrived && !ev.stale && ev.level !== 'UNKNOWN' && ev.timeUntilDepartureMinutes !== undefined && (
        <strong>
          {duration(ev.timeUntilDepartureMinutes)} until expected departure.
          The transfer gap includes time already spent at the station.
        </strong>
      )}
      {!ev.stale && changed && (
        <p>
          The naive tracker still uses {hm(ev.scheduledDepartureB)}.
          Fog Mode uses the {ev.etdB?.provenance} departure at {hm(ev.etdB?.at)}.
        </p>
      )}
      <p>{current.explanation.en.replace(/^\[SIMULATED\]\s*/, '')}</p>
      <p className="rp-caption">Raw margin is the transfer gap minus your required time. Fog Mode also accounts for uncertainty.</p>
    </section>

    <ActionWindow evaluation={ev} required={current.requiredTransferMinutes} />

    <section className="panel rp-details" aria-label="Train updates and timeline">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>Train updates at {station} · IST</h2>
        <DataChip mode={ev.dataLabel} compact />
      </div>
      <div className="rp-trains">
        <Train number={current.trainA?.trainNumber ?? 'First train'} event="Arrival" point={ev.etaA} age={ev.ageMinutesA} />
        <Train number={current.trainB?.trainNumber ?? 'Connection'} event="Departure" point={ev.etdB} age={ev.ageMinutesB} />
      </div>
      <h2>Risk timeline</h2>
      <p>Choose an earlier check to return to what was known then.</p>
      <div className="rp-history">
        <div className="rp-columns rp-history-head">
          <span>IST</span>
          <span>Naive tracker</span>
          <span>Fog Mode</span>
        </div>
        {frames.map((frame, index) => (
          <button
            key={frame.at}
            type="button"
            className="rp-columns"
            onClick={() => seek(index)}
            aria-current={frame === current ? 'step' : undefined}
          >
            <time dateTime={frame.at}>{hm(frame.at)}</time>
            <RiskBadge level={frame.baseline?.level} size="sm" suffix={frame.fogMode.stale ? 'Stale' : undefined} />
            <RiskBadge level={frame.fogMode.level} size="sm" />
          </button>
        ))}
      </div>
    </section>
  </>;
}

export function Outcome({ ending, passenger, custom, back }: {
  ending: NonNullable<ReturnType<typeof visibleOutcome>>;
  passenger: Passenger;
  custom: string;
  back: () => void;
}) {
  const { gap, arrival, departure } = ending;
  const required = passenger.profilePreset === 'custom'
    ? passenger.requiredTransferMinutes
    : PROFILE_MINUTES[passenger.profilePreset];
  const rows: [ProfilePreset, string, number][] = (Object.keys(profiles) as (keyof typeof profiles)[])
    .map(id => [id, id === 'extra_mobility' ? 'Extra mobility' : profiles[id], PROFILE_MINUTES[id]]);
  if (/^\d+$/.test(custom) && Number(custom) >= 1 && Number(custom) <= 240)
    rows.push(['custom', 'Custom', Number(custom)]);

  return (
    <section className="panel rp-outcome" aria-label="Retrospective outcome">
      <span className="rp-outcome-badge">SIMULATED · Retrospective outcome · Not a prediction</span>
      <h2 role="status">
        {gap >= required ? 'Enough time on paper' : 'Not enough transfer time'} · {duration(gap - required)} margin
      </h2>
      <p className="mt-2 mb-0 text-slate-700">
        Patna Junction · Observed arrival <b className="tabular">{hm(arrival)}</b> → observed departure{' '}
        <b className="tabular">{hm(departure)}</b> IST.
      </p>

      <div className="rp-outcome-summary">
        <div className="rp-outcome-stat">
          <span>Observed transfer gap</span>
          <b>{duration(gap)}</b>
        </div>
        <div className="rp-outcome-stat">
          <span>Your transfer need</span>
          <b>{duration(required)}</b>
        </div>
        <div className="rp-outcome-stat">
          <span>Final margin</span>
          <b>{gap >= required ? '+' : ''}{duration(gap - required)}</b>
        </div>
      </div>

      <div className="rp-outcome-table-wrap" role="region" aria-label="Transfer comparison by profile" tabIndex={0}>
        <table>
          <caption>Same trains, different transfer needs</caption>
          <thead>
            <tr>
              <th>Profile</th>
              <th>Needs</th>
              <th>Margin</th>
              <th>Feasible?</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([id, name, minutes]) => (
              <tr
                key={id}
                aria-current={id === passenger.profilePreset}
                data-feasible={gap >= minutes ? 'true' : 'false'}
              >
                <th scope="row">{name}</th>
                <td className="tabular">{duration(minutes)}</td>
                <td className="tabular">{gap > minutes ? '+' : ''}{duration(gap - minutes)}</td>
                <td>{gap >= minutes ? 'Yes' : 'No'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="rp-caption">
        The gap is fixed. A longer transfer leaves less time to spare. Select Custom above to try your own time.
      </p>
      <p className="rp-caption">
        Temporal feasibility does not establish whether a passenger actually boarded the train.
      </p>
      <div className="mt-4">
        <button type="button" className="btn-secondary" onClick={back}>
          ← Last decision before the outcome
        </button>
      </div>
    </section>
  );
}

export function Replay({ scenarios }: { scenarios: Scenario[] }) {
  if (scenarios.some(s => s.label !== 'SIMULATED')) throw new Error('Public Replay accepts only simulations.');
  const [state, dispatch] = useReducer(
    playback,
    scenarios.find(s => s.id === 'patna') ?? scenarios.find(s => s.id === 'recovery') ?? scenarios[0]!,
    start,
  );
  const [profile, setProfile] = useState<ProfilePreset>('luggage');
  const [custom, setCustom] = useState('25');
  const [speed, setSpeed] = useState(1);
  const { scenario, index, steps, playing } = state;
  const last = steps.length - 1;
  const at = steps[index]!;
  const passenger: Passenger | null = profile !== 'custom'
    ? { profilePreset: profile }
    : /^\d+$/.test(custom) && Number(custom) >= 1 && Number(custom) <= 240
      ? { profilePreset: 'custom', requiredTransferMinutes: Number(custom) }
      : null;
  const seek = (index: number) => dispatch({ type: 'seek', index });
  const frames = passenger && visibleFrames(state, passenger);
  const ending = visibleOutcome(state);
  const featured = scenarios.find(s => s.id === 'patna');

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => dispatch({ type: 'advance' }), 4000 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, index, speed, scenario]);

  return (
    <div className="replay">
      <div className="rp-heading">
        <div>
          <h1>Connection replay</h1>
          <p className="rp-heading-sub">
            Same trains. Different passengers. Different connection decisions. Step through as-of reconstructions without future leakage.
          </p>
        </div>
        <DataChip mode="SIMULATED" detail="Not live" />
      </div>

      <section className="panel rp-player" aria-label="Replay controls">
        {featured && scenario !== featured ? (
          <div className="rp-featured-banner">
            <div>
              <strong><Sparkles size={14} aria-hidden />Featured journey</strong>
              <p>Explore the multi-step Patna Junction interchange and compare passenger profiles against the observed gap.</p>
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => dispatch({ type: 'switch', scenario: featured })}
            >
              Try the featured Patna Junction journey
              <ArrowRight size={15} aria-hidden />
            </button>
          </div>
        ) : featured && scenario === featured ? (
          <span className="rp-featured-active">
            <Sparkles size={13} aria-hidden />
            Featured Patna Junction scenario
          </span>
        ) : null}

        <div className="rp-fields">
          <div>
            <label htmlFor="rp-story">Scenario</label>
            <select
              id="rp-story"
              value={scenario.id}
              onChange={e => dispatch({ type: 'switch', scenario: scenarios.find(s => s.id === e.target.value)! })}
            >
              {scenarios.map(s => (
                <option value={s.id} key={s.id}>{stories[s.id]?.[0] ?? s.title}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="rp-profile">Transfer profile</label>
            <select
              id="rp-profile"
              value={profile}
              onChange={e => {
                dispatch({ type: 'profile' });
                setProfile(e.target.value as ProfilePreset);
              }}
            >
              {(Object.keys(profiles) as (keyof typeof profiles)[]).map(id => (
                <option key={id} value={id}>{profiles[id]} · {PROFILE_MINUTES[id]} min</option>
              ))}
              <option value="custom">Custom</option>
            </select>
          </div>
          {profile === 'custom' && (
            <div>
              <label htmlFor="rp-minutes">Minutes</label>
              <input
                id="rp-minutes"
                className="tabular"
                inputMode="numeric"
                value={custom}
                aria-invalid={!passenger}
                onChange={e => { dispatch({ type: 'profile' }); setCustom(e.target.value); }}
              />
            </div>
          )}
        </div>

        <div className="rp-story-meta">
          <div>
            <p className="rp-story-desc">{stories[scenario.id]?.[1]}</p>
            <p className="rp-caption">
              {scenario.ending
                ? 'SIMULATED · Reconstructed from observed timestamps.'
                : 'Reconstructed from simulated updates.'}{' '}
              Not recorded live predictions.
            </p>
          </div>
          {!ending && passenger && (
            <a
              className="rp-jump"
              href="#rp-lab"
              onClick={e => {
                e.preventDefault();
                document.getElementById('rp-lab')?.focus();
              }}
            >
              Try alert decisions ↓
            </a>
          )}
        </div>

        <div className="rp-controls">
          <div className="rp-clock">
            <span>As-of clock · {date.format(Date.parse(at))}</span>
            <time className="tabular" dateTime={at}>{hm(at)} IST</time>
          </div>
          <div className="rp-track">
            <input
              type="range"
              min={0}
              max={last}
              step={1}
              value={index}
              aria-label="Replay step"
              aria-valuetext={hm(at) + ' IST, step ' + (index + 1) + ' of ' + steps.length}
              onChange={e => seek(Number(e.target.value))}
            />
            <span className="tabular">Step {index + 1} of {steps.length} · {4 / speed}s per step</span>
          </div>
          <div className="rp-buttons">
            <button
              type="button"
              className="primary"
              disabled={!passenger}
              onClick={() => dispatch({ type: 'toggle' })}
            >
              {playing ? <Pause size={17} aria-hidden /> : <Play size={17} aria-hidden />}
              {playing ? 'Pause' : index === last ? 'Replay' : 'Play'}
            </button>
            <button type="button" className="rp-reset" onClick={() => dispatch({ type: 'restart' })}>
              <RotateCcw size={16} aria-hidden />
              Restart
            </button>
            <select aria-label="Playback speed" value={speed} onChange={e => setSpeed(Number(e.target.value))}>
              {[0.5, 1, 2, 4].map(value => <option key={value} value={value}>{value}×</option>)}
            </select>
          </div>
        </div>
      </section>

      {ending && passenger ? (
        <Outcome ending={ending} passenger={passenger} custom={custom} back={() => seek(index - 1)} />
      ) : frames ? (
        <>
          <Comparison frames={frames} station={scenario.interchangeStation} seek={seek} />
          <Reliability frames={frames} state={state} dispatch={dispatch} />
        </>
      ) : (
        <p className="error" role="alert">Enter a whole transfer time from 1 to 240 minutes to compare.</p>
      )}
    </div>
  );
}
