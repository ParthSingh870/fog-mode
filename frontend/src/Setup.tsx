import { useState } from 'react';
import {
  Accessibility, ArrowRight, CalendarDays, Check, Clock3, Footprints, History, Info, Luggage,
  MapPin, PersonStanding, RotateCcw, Route, TrainFront, UsersRound, type LucideIcon,
} from 'lucide-react';
import { PROFILE_MINUTES, type DataLabel, type ProfilePreset } from '../../shared/types';
import { continuousDemo, demo, prepare, stationName, type Errors, type FormValues } from './journey';
import type { CreateJourneyInput } from '../../backend/services/journeyService';

const options: {
  id: ProfilePreset;
  label: string;
  desc: string;
  Icon: LucideIcon;
}[] = [
  { id: 'normal', label: 'Standard', desc: 'Light bag, normal walking pace', Icon: Footprints },
  { id: 'luggage', label: 'Luggage', desc: 'Suitcases or heavy bags', Icon: Luggage },
  { id: 'family', label: 'Family', desc: 'Travelling with children or group', Icon: UsersRound },
  { id: 'senior', label: 'Senior', desc: 'Unrushed platform transfer', Icon: PersonStanding },
  { id: 'extra_mobility', label: 'Mobility', desc: 'Step-free or assisted transfer', Icon: Accessibility },
  { id: 'custom', label: 'Custom', desc: 'Set your own minutes (1–240)', Icon: Clock3 },
];

type FieldName = Exclude<keyof FormValues, 'profilePreset'>;
interface Props {
  mode: DataLabel;
  values: FormValues;
  update: (values: FormValues) => void;
  submit: (input: CreateJourneyInput) => void;
  pending: boolean;
  continuous: boolean;
  alternatives?: boolean;
  active: boolean;
  failure: string;
}

export function Setup({ mode, values, update, submit, pending, failure, continuous, active, alternatives }: Props) {
  const [errors, setErrors] = useState<Errors>({});
  const simulated = mode === 'SIMULATED';
  const change = (name: keyof FormValues, value: string) => {
    update({ ...values, [name]: value });
    setErrors(previous => ({ ...previous, [name]: undefined }));
  };

  function field(name: FieldName, title: string, placeholder = '') {
    const date = name === 'trainADate' || name === 'trainBDate';
    const station = name === 'interchangeStation' || name === 'destinationStation';
    const Icon = date ? CalendarDays : station ? MapPin : TrainFront;
    return <div className="min-w-0">
      <label htmlFor={name}>
        {name.startsWith('train') && <span className="sr-only">{name.startsWith('trainA') ? 'Incoming ' : 'Connecting '}</span>}
        {title}
      </label>
      <div className="input-wrap">
        {name !== 'customMinutes' && <Icon size={17} aria-hidden />}
        <input
          id={name}
          name={name}
          value={values[name]}
          required={name !== 'destinationStation'}
          disabled={pending}
          type={date ? 'date' : 'text'}
          placeholder={placeholder}
          inputMode={station || date ? 'text' : 'numeric'}
          pattern={name === 'trainANumber' || name === 'trainBNumber' ? '\\s*[0-9]{3,10}\\s*' : undefined}
          autoCapitalize={station ? 'characters' : 'off'}
          onChange={e => change(name, station ? e.target.value.toUpperCase() : e.target.value)}
          aria-invalid={!!errors[name]}
          aria-describedby={
            errors[name]
              ? name + '-error'
              : name === 'destinationStation'
                ? 'destination-help'
                : name === 'interchangeStation'
                  ? 'interchange-help'
                  : name === 'customMinutes'
                    ? 'custom-minutes-help'
                    : undefined
          }
          className={station ? 'uppercase tabular' : 'tabular'}
        />
      </div>
      {errors[name] && <p className="error" id={name + '-error'}>{errors[name]}</p>}
      {station && ['PNBE','NDLS'].includes(values[name].trim()) && (
        <p className="station-resolved">
          <MapPin size={14} aria-hidden />
          {stationName(values[name].trim())}
        </p>
      )}
    </div>;
  }

  return <>
    <section className="scene" aria-label="Journey setup overview">
      <div className="scene-copy">
        <span className="scene-kicker">
          <TrainFront size={14} aria-hidden />
          Two-train transfer monitor
        </span>
        <h1>Plan your connection</h1>
        <p>Track both trains together so you know early if your interchange window is shrinking.</p>
        <div className="scene-actions">
          <a className="scene-demo-btn" href="#replay">
            <History size={16} aria-hidden />
            Try Replay Demo
            <ArrowRight size={16} aria-hidden />
          </a>
        </div>
      </div>
    </section>

    <form className="setup-grid" noValidate onSubmit={event => {
      event.preventDefault();
      const result = prepare(values, mode);
      if ('errors' in result) {
        setErrors(result.errors);
        const first = Object.keys(result.errors)[0]!;
        document.getElementById(first)?.focus();
      } else submit(result.input);
    }}>
      <section className="panel route-panel" aria-labelledby="trains">
        <div className="section-title">
          <Route size={20} aria-hidden />
          <h2 id="trains">Journey details</h2>
          {simulated && (
            <button
              type="button"
              disabled={pending}
              className="text-action ml-auto"
              onClick={() => { update(continuous ? continuousDemo(undefined, alternatives) : demo); setErrors({}); }}
            >
              <RotateCcw size={15} aria-hidden /> Reset demo
            </button>
          )}
        </div>

        <div className="route">
          <div className="route-step">
            <span className="step-tag">1 · Incoming train</span>
            <div className="leg">
              {field('trainANumber', 'Train number', 'e.g. 12367')}
              {field('trainADate', 'Origin start date')}
            </div>
          </div>

          <div className="route-step via">
            <span className="step-tag">2 · Interchange station</span>
            {field('interchangeStation', 'Station code', 'e.g. PNBE')}
            <p className="intro" id="interchange-help">Railway station code where you change trains.</p>
          </div>

          <div className="route-step">
            <span className="step-tag">3 · Connecting train</span>
            <div className="leg">
              {field('trainBNumber', 'Train number', 'e.g. 20801')}
              {field('trainBDate', 'Origin start date')}
            </div>
          </div>
          {continuous && alternatives && (
            <div className="route-step">
              <span className="step-tag">4 · Final destination</span>
              {field('destinationStation', 'Destination code (optional)', 'e.g. NDLS')}
              <p className="intro" id="destination-help">Add this to look for backup trains from your interchange.
                {simulated && ' The simulation supports PNBE to NDLS only.'}</p>
            </div>
          )}
        </div>

        <p className="note">
          <Info size={16} aria-hidden />
          <span>Enter the date each train starts from its origin station. For overnight journeys, this may be the day before you change trains.</span>
        </p>
      </section>

      <section className="panel transfer-panel" aria-labelledby="transfer">
        <div className="section-title">
          <Footprints size={20} aria-hidden />
          <h2 id="transfer">Transfer profile</h2>
        </div>
        <p className="intro">Choose how much station time you need from arrival to reaching the connecting train, including luggage, stairs or lifts.</p>

        <fieldset disabled={pending} className="profile-grid">
          <legend className="sr-only">Passenger transfer profile</legend>
          {options.map(({ id, label, desc, Icon }) => (
            <label key={id} className="profile">
              <input
                type="radio"
                name="profilePreset"
                value={id}
                className="sr-only"
                checked={values.profilePreset === id}
                onChange={() => change('profilePreset', id)}
              />
              {values.profilePreset === id && <Check className="tick" size={16} aria-hidden />}
              <div className="profile-body">
                <div className="profile-head">
                  <Icon size={19} aria-hidden />
                  <span className="profile-title">{label}</span>
                </div>
                <p className="profile-desc mt-1">{desc}</p>
              </div>
              <span className="profile-time tabular">
                {id === 'custom' ? 'Set time' : PROFILE_MINUTES[id] + ' min'}
              </span>
            </label>
          ))}
        </fieldset>

        {values.profilePreset === 'custom' && (
          <div className="mt-4">
            {field('customMinutes', 'Custom transfer time (minutes)', '1–240')}
            <p className="intro" id="custom-minutes-help">Whole minutes (1–240) you need from arrival to reaching the connecting train.</p>
          </div>
        )}

        {failure && <p className="error mt-3" role="alert">{failure}</p>}

        {active ? (
          <div className="mt-5 space-y-3">
            <p className="text-sm font-medium text-slate-700">Stop your current monitored journey before starting another.</p>
            <a href="#monitor" className="primary w-full">
              Return to monitor
              <ArrowRight size={18} aria-hidden />
            </a>
          </div>
        ) : (
          <button type="submit" disabled={pending} className="primary w-full mt-6">
            {pending ? 'Starting…' : continuous ? 'Start monitoring' : 'Check connection'}
            <ArrowRight size={19} aria-hidden />
          </button>
        )}
      </section>
    </form>

    <p className="mode-note">
      {simulated && continuous
        ? 'SIMULATED · Follows both trains through accelerated checks. No live railway data.'
        : simulated
          ? 'SIMULATED · Fixed demo for 99201 → 99202 at PNBE on 17 Dec 2026. Other journeys may have no data.'
          : mode === 'RECORDED'
            ? 'RECORDED · Historical observations only, not live predictions.'
            : 'LIVE · Results depend on available railway updates.'}
      {continuous && ' Keep this tab open. Reloading loses journey controls, not the server journey.'}
    </p>
  </>;
}
