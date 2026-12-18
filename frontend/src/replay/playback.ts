import { replay, type Passenger, type Scenario } from './engine';

export interface Playback {
  scenario: Scenario;
  steps: string[];
  index: number;
  playing: boolean;
}

export function start(scenario: Scenario): Playback {
  // Only receipt/tick instants determine scrubber bounds, never future assessments.
  const times = [...scenario.ticks, ...scenario.observations.map(o => o.fetchedAt)];
  const steps = [...new Set(times.map(t => Date.parse(t)))].sort((a, b) => a - b)
    .map(ms => new Date(ms).toISOString());
  return { scenario, steps, index: 0, playing: false };
}

type Action = { type: 'switch'; scenario: Scenario } | { type: 'seek'; index: number }
  | { type: 'toggle' | 'pause' | 'advance' | 'restart' };

export function playback(state: Playback, action: Action): Playback {
  const last = state.steps.length - 1;
  switch (action.type) {
    case 'switch': return start(action.scenario);
    case 'restart': return { ...state, index: 0, playing: false };
    case 'pause': return { ...state, playing: false };
    case 'seek': return { ...state, index: Math.max(0, Math.min(action.index, last)), playing: false };
    case 'toggle': return { ...state, index: state.index === last ? 0 : state.index, playing: !state.playing && last > 0 };
    case 'advance': return state.playing
      ? { ...state, index: state.index + 1, playing: state.index + 1 < last } : state;
  }
}

export function visibleFrames(state: Playback, passenger: Passenger) {
  return replay(state.scenario, passenger, { now: () => state.steps[state.index]! });
}
