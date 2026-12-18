import { useState } from 'react';
import {
  Accessibility, ArrowRight, CalendarDays, Check, Clock3, Footprints, Info, Luggage,
  MapPin, PersonStanding, RotateCcw, Route, TrainFront, UsersRound, type LucideIcon,
} from 'lucide-react';
import { PROFILE_MINUTES, type DataLabel, type ProfilePreset } from '../../shared/types';
import { continuousDemo, demo, prepare, stationName, type Errors, type FormValues } from './journey';
import type { CreateJourneyInput } from '../../backend/services/journeyService';

const options: [ProfilePreset, string, LucideIcon][] = [
  ['normal', 'Standard', Footprints], ['luggage', 'Luggage', Luggage],
  ['family', 'Family', UsersRound], ['senior', 'Senior', PersonStanding],
  ['extra_mobility', 'Mobility', Accessibility], ['custom', 'Custom', Clock3],
];

type FieldName = Exclude<keyof FormValues, 'profilePreset'>;
interface Props {
  mode: DataLabel;
  values: FormValues;
  update: (values: FormValues) => void;
  submit: (input: CreateJourneyInput) => void;
  pending: boolean;
  continuous: boolean;
  active: boolean;
  failure: string;
}

export function Setup({ mode, values, update, submit, pending, failure, continuous, active }: Props) {
  const [errors, setErrors] = useState<Errors>({});
  const simulated = mode === 'SIMULATED';
  const change = (name: keyof FormValues, value: string) => {
    update({ ...values, [name]: value });
    setErrors(previous => ({ ...previous, [name]: undefined }));
  };

  function field(name: FieldName, title: string, placeholder = '') {
    const date = name === 'trainADate' || name === 'trainBDate';
    const station = name === 'interchangeStation';
    const Icon = date ? CalendarDays : station ? MapPin : TrainFront;
    return <div className="min-w-0">
      <label htmlFor={name}>{date && <span className="sr-only">
        {name === 'trainADate' ? 'First train ' : 'Connecting train '}
      </span>}{title}</label>
      <div className="input-wrap">
        {name !== 'customMinutes' && <Icon size={18} aria-hidden />}
        <input id={name} name={name} value={values[name]} required disabled={pending}
          type={date ? 'date' : 'text'} placeholder={placeholder}
          inputMode={station || date ? 'text' : 'numeric'}
          autoCapitalize={station ? 'characters' : 'off'}
          onChange={e => change(name, station ? e.target.value.toUpperCase() : e.target.value)}
          aria-invalid={!!errors[name]} aria-describedby={errors[name] ? name + '-error' : undefined}
          className={station ? 'uppercase' : ''} />
      </div>
      {errors[name] && <p className="error" id={name + '-error'}>{errors[name]}</p>}
      {station && values[name].trim() === 'PNBE' && <p className="mt-1">{stationName('PNBE')}</p>}
    </div>;
  }

  return <>
    <div className="scene">
      <div>
        <h1>Plan your connection</h1>
        <p>Check if you’ll have enough time to change trains.</p>
        <a className="text-action" href="#replay">Try Replay Demo <ArrowRight size={18} aria-hidden /></a>
      </div>
    </div>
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
          <Route aria-hidden /><h2 id="trains">Journey details</h2>
          {simulated && <button type="button" disabled={pending} className="text-action ml-auto"
            onClick={() => { update(continuous ? continuousDemo() : demo); setErrors({}); }}>
            <RotateCcw size={15} aria-hidden /> Reset demo
          </button>}
        </div>
        <div className="route">
          <div className="leg">
            {field('trainANumber', 'First train number', 'Train number')}
            {field('trainADate', 'Start date')}
          </div>
          <div className="via">{field('interchangeStation', 'Interchange station', 'Station code')}</div>
          <div className="leg">
            {field('trainBNumber', 'Connecting train number', 'Train number')}
            {field('trainBDate', 'Start date')}
          </div>
        </div>
        <p className="note"><Info size={16} aria-hidden />Use the date each train starts from its origin station.</p>
      </section>
      <section className="panel transfer-panel" aria-labelledby="transfer">
        <div className="section-title"><Footprints aria-hidden /><h2 id="transfer">Transfer time</h2></div>
        <p className="intro">How much time do you need to change trains?</p>
        <fieldset disabled={pending} className="grid grid-cols-3 gap-2.5">
          <legend className="sr-only">Passenger transfer profile</legend>
          {options.map(([id, label, Icon]) =>
            <label key={id} className="profile">
              <input type="radio" name="profilePreset" value={id} className="sr-only"
                checked={values.profilePreset === id} onChange={() => change('profilePreset', id)} />
              {values.profilePreset === id && <Check className="tick" size={16} aria-hidden />}
              <Icon size={23} aria-hidden />
              {label}
              <span>{id === 'custom' ? 'Set time' : PROFILE_MINUTES[id] + ' min'}</span>
            </label>)}
        </fieldset>
        {values.profilePreset === 'custom' && <div className="mt-4">
          {field('customMinutes', 'Transfer time in minutes', '1–240')}
        </div>}
        {failure && <p className="error mt-3" role="alert">{failure}</p>}
        {active ? <><p className="mt-3">Stop your current journey before starting another.</p>
          <a href="#monitor" className="primary">Return to monitor</a></> :
          <button type="submit" disabled={pending} className="primary w-full">
            {pending ? 'Please wait…' : continuous ? 'Start monitoring' : 'Check connection'}<ArrowRight size={19} aria-hidden />
          </button>}
      </section>
    </form>
    <p className="mode-note">
      {simulated && continuous ? 'SIMULATED · Follow both trains through six accelerated checks. No live railway data.' :
        simulated ? 'SIMULATED · Fixed demo for 99201 → 99202 at PNBE on 17 Dec 2026. Other journeys may have no data.' :
        mode === 'RECORDED' ? 'RECORDED · Historical observations only, not live predictions.' :
        'LIVE · Results depend on available railway updates.'}
      {continuous && ' Keep this tab open. Reloading loses journey controls, not the server journey.'}
    </p>
  </>;
}
