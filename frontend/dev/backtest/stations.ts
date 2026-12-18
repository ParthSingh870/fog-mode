import { normaliseRailRadarResponse } from '../../../backend/services/normaliser';
import { reconstruct, type StationFixture } from '../../src/replay/stations';
import type { Experiment } from './evaluate';

/** Private inputs are supplied by the caller. No files, remote fetch or publication. */
export function recordedSnapshot(raw: unknown, fetchedAt: string) {
  if (!fetchedAt || !/T.*(Z|[+-]\d\d:\d\d)$/.test(fetchedAt) || !Number.isFinite(Date.parse(fetchedAt)))
    throw new Error('A real receipt timestamp with timezone is required');
  return normaliseRailRadarResponse(raw, { label: 'RECORDED', source: 'recorded', fetchedAt });
}

export function stationExperiment(fixture: StationFixture): Experiment {
  const scenario = reconstruct(fixture);
  const { outcome, cutoff, label } = fixture;
  return { scenario, cutoff, outcome: outcome ? {
    kind: label, arrival: outcome.arrival.at, departure: outcome.departure.at,
  } : null };
}
