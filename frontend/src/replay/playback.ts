import { replay, type Passenger, type Scenario } from './engine';

export interface Playback {
  scenario: Scenario;
  steps: string[];
  index: number;
  playing: boolean;
  duplicates: string[];
  acknowledged: string[];
  frozenAt?: string;
}

export function start(scenario: Scenario): Playback {
  // Only receipt/tick instants determine scrubber bounds, never future assessments.
  const times = [...scenario.ticks, ...scenario.observations.map(o => o.fetchedAt)];
  if (scenario.ending) times.push(scenario.ending.departure);
  const steps = [...new Set(times.map(t => Date.parse(t)))].sort((a, b) => a - b)
    .map(ms => new Date(ms).toISOString());
  return { scenario, steps, index: 0, playing: false, duplicates: [], acknowledged: [] };
}

type Action = { type: 'switch'; scenario: Scenario } | { type: 'seek'; index: number }
  | { type: 'toggle' | 'pause' | 'advance' | 'restart' | 'duplicate' | 'freeze' | 'ack' | 'profile' };

export function playback(state: Playback, action: Action): Playback {
  const last = state.steps.length - 1;
  const at = state.steps[state.index]!;
  const cutoff = state.scenario.decisionCutoff;
  switch (action.type) {
    case 'switch': return start(action.scenario);
    case 'restart': return start(state.scenario);
    case 'profile': return { ...state, playing: false, acknowledged: [] };
    case 'ack': return state.acknowledged.includes(at) ? state :
      { ...state, playing: false, acknowledged: [...state.acknowledged, at] };
    case 'duplicate': {
      if (state.frozenAt || state.duplicates.includes(at) || (cutoff && Date.parse(at) >= Date.parse(cutoff))) return state;
      const next = state.steps[state.index + 1];
      const receipt = new Date(Date.parse(at) + 60_000).toISOString();
      if (next && receipt >= next) return state;
      const steps = [...state.steps];
      steps.splice(state.index + 1, 0, receipt);
      return { ...state, playing: false, index: state.index + 1, steps,
        duplicates: [...state.duplicates, receipt] };
    }
    case 'freeze': {
      if (state.frozenAt || (cutoff && Date.parse(at) + 16 * 60_000 > Date.parse(cutoff))) return state;
      const tick = new Date(Date.parse(at) + 16 * 60_000).toISOString();
      return { ...state, playing: false, frozenAt: at, index: state.index + 1,
        steps: [...state.steps.slice(0, state.index + 1), tick] };
    }
    case 'pause': return { ...state, playing: false };
    case 'seek': {
      const index = Math.max(0, Math.min(action.index, last));
      if (index >= state.index) return { ...state, index, playing: false };
      const target = state.steps[index]!;
      const duplicates = state.duplicates.filter(t => t <= target);
      return { ...start(state.scenario), index, duplicates,
        steps: [...start(state.scenario).steps, ...duplicates].sort(),
        acknowledged: state.acknowledged.filter(t => t <= target) };
    }
    case 'toggle': return { ...(state.index === last ? start(state.scenario) : state), playing: !state.playing && last > 0 };
    case 'advance': return state.playing
      ? { ...state, index: state.index + 1, playing: state.index + 1 < last } : state;
  }
}

export function visibleOutcome(state: Playback) {
  const ending = state.scenario.ending;
  if (!ending || state.frozenAt || Date.parse(state.steps[state.index]!) < Date.parse(ending.departure)) return;
  return { ...ending, gap: (Date.parse(ending.departure) - Date.parse(ending.arrival)) / 60_000 };
}

export function visibleFrames(state: Playback, passenger: Passenger) {
  const { scenario, frozenAt } = state;
  const allowed = (time: string) => !frozenAt || Date.parse(time) <= Date.parse(frozenAt);
  const observations = scenario.observations.filter(o => allowed(o.fetchedAt));
  const branch = { ...scenario, observations, ticks: scenario.ticks.filter(allowed) };
  for (const fetchedAt of state.duplicates) {
    const prefix = replay(branch, passenger, { now: () => fetchedAt });
    const latest = prefix.at(-1)!;
    for (const snapshot of [latest.trainA, latest.trainB]) {
      if (snapshot) observations.push({ ...snapshot, fetchedAt });
    }
  }
  return replay(branch, passenger, { now: () => state.steps[state.index]! });
}
