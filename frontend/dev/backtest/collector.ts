import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { normaliseRailRadarResponse, RailRadarLiveResponseSchema } from '../../../backend/services/normaliser';
import type { StationCall } from '../../../shared/types';

const date = z.string().regex(/^\d{4}-\d\d-\d\d$/).refine(s => {
  const ms = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
});
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/)
  .refine(s => date.safeParse(s.slice(0, 10)).success && Number.isFinite(Date.parse(s)));
const istDay = (ms: number) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const manifest = z.object({
  schemaVersion: z.literal(1), campaignKey: z.string().regex(/^\d{3,10}_\d{3,10}_[A-Z0-9]{2,10}$/),
  updatedAt: timestamp, campaignHttpAttemptsUsed: z.number().int().nonnegative(),
  campaignCap: z.number().int().positive(), failedTrainKeys: z.array(z.string()).default([]),
  pairs: z.record(z.string(), z.unknown()),
});
const train = z.string().regex(/^\d{3,10}$/);
const identity = z.object({
  pairKey: z.string(), interchangeDate: date, interchangeStation: z.string().regex(/^[A-Z0-9]{2,10}$/),
  trainANumber: train, trainAStartDate: date, trainBNumber: train, trainBStartDate: date,
  trainAFile: z.string(), trainBFile: z.string(), updatedAt: timestamp,
});
type Entry = z.infer<typeof identity>;
type Leg = {
  trainNumber: string; startDate: string; scheduled: string; observed: string;
  upstream: StationCall[]; sourceKnown: boolean;
};
export interface Pair { id: number; station: string; a: Leg; b: Leg; gapMs: number }

class Exclusion extends Error {}
function requireField(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Exclusion(reason);
}

// Refuse links on the way to the directory, including Windows junctions.
export function localPath(input: string) {
  requireField(input && !input.split(/[\\/]/).includes('..') && !/^(?:\\\\|\/\/)/.test(input), 'unsafe_path');
  const absolute = path.resolve(input);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    requireField(!/[:]|[. ]$/.test(part), 'unsafe_path');
    current = path.join(current, part);
    requireField(!lstatSync(current).isSymbolicLink(), 'unsafe_path');
  }
  return realpathSync.native(absolute);
}

function read(root: string, name: string): unknown {
  const file = path.join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  requireField(stat, 'missing_file');
  requireField(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
    path.relative(root, realpathSync.native(file)) === name, 'unsafe_path');
  requireField(stat.size <= 16 * 1024 * 1024, 'oversized_file');
  const raw = readFileSync(file, 'utf8');
  // JSON.parse silently keeps only the last occurrence of a duplicate pair key.
  // Count syntactic keys against decoded object members, including escaped names.
  let members = 0;
  const parsed: unknown = JSON.parse(raw, function (_key, value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length;
    return value;
  });
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)) if (token[1]) members--;
  requireField(members === 0, 'duplicate_json_member');
  return parsed;
}

function leg(root: string, entry: Entry, incoming: boolean): Leg {
  const trainNumber = incoming ? entry.trainANumber : entry.trainBNumber;
  const startDate = incoming ? entry.trainAStartDate : entry.trainBStartDate;
  const file = incoming ? entry.trainAFile : entry.trainBFile;
  requireField(file === trainNumber + '_' + startDate + '.json', 'unsafe_or_wrong_filename');
  const raw = RailRadarLiveResponseSchema.parse(read(root, file));
  requireField(raw.success && raw.data.trainNumber === trainNumber && raw.data.startDate === startDate &&
    startDate <= entry.interchangeDate, 'invalid_run');
  requireField(!/cancel|short.terminat|^terminated$/i.test(raw.data.status ?? ''), 'cancelled_or_terminated');
  const stops = raw.data.route.filter(s => s.isHalt !== false);
  const station = entry.interchangeStation;
  const indices = stops.flatMap((s, i) => s.stationCode.toUpperCase() === station ? [i] : []);
  requireField(indices.length === 1, 'missing_or_ambiguous_station');
  const index = indices[0]!;
  // Discard every forecast and all downstream stops before normalization.
  const route = stops.slice(0, index + 1).map(s => {
    for (const value of [s.scheduledArrival, s.scheduledDeparture, s.actualArrival, s.actualDeparture]) {
      if (value != null && value !== '') {
        requireField(timestamp.safeParse(value).success, 'invalid_timestamp');
        requireField(istDay(Date.parse(value)) >= startDate, 'timestamp_before_run');
      }
    }
    return { stationCode: s.stationCode, status: s.status, cancelled: s.cancelled, terminated: s.terminated,
      provenance: s.provenance, scheduledArrival: precise(s.scheduledArrival), scheduledDeparture: precise(s.scheduledDeparture),
      // Convert explicit offsets without losing fractional seconds in the normaliser.
      actualArrival: precise(s.actualArrival), actualDeparture: precise(s.actualDeparture) };
  });
  // The manifest update is a deterministic normalizer placeholder only, never a receipt.
  const snapshot = normaliseRailRadarResponse({ success: true, data: { trainNumber, startDate, route } },
    { label: 'RECORDED', source: 'recorded', fetchedAt: entry.updatedAt });
  const target = snapshot.calls[index]!;
  requireField(!target.cancelled && (incoming || !target.terminated), 'cancelled_or_terminated');
  const point = incoming ? target.arrival : target.departure;
  const scheduled = incoming ? target.scheduledArrival : target.scheduledDeparture;
  requireField(scheduled && istDay(Date.parse(scheduled)) === entry.interchangeDate, 'missing_or_wrong_schedule');
  requireField(point?.provenance === 'observed', 'missing_observation');
  const observed = point.at;
  requireField(istDay(Date.parse(observed)) >= startDate && Date.parse(observed) <= Date.parse(entry.updatedAt),
    'impossible_observation');
  const upstream = snapshot.calls.slice(0, index);
  let prior = -Infinity;
  let priorSchedule = -Infinity;
  for (const [i, call] of snapshot.calls.entries()) {
    for (const schedule of [call.scheduledArrival, call.scheduledDeparture]) {
      if (!schedule) continue;
      requireField(Date.parse(schedule) >= priorSchedule, 'inconsistent_schedule');
      priorSchedule = Date.parse(schedule);
    }
    if (i < index) requireField(!call.terminated, 'cancelled_or_terminated');
    for (const event of [call.arrival, call.departure]) {
      if (event?.provenance !== 'observed') continue;
      requireField(!call.cancelled && !/^scheduled$/i.test(route[i]!.provenance ?? '') &&
        Date.parse(event.at) >= prior && istDay(Date.parse(event.at)) >= startDate &&
        Date.parse(event.at) <= Date.parse(entry.updatedAt), 'inconsistent_observations');
      prior = Date.parse(event.at);
    }
  }
  requireField(!incoming || upstream.some(c => c.arrival?.provenance === 'observed' ||
    c.departure?.provenance === 'observed'), 'insufficient_observed_stops');
  return { trainNumber, startDate, scheduled, observed, upstream,
    sourceKnown: timestamp.safeParse(raw.data.lastUpdatedAt).success };
}

function precise(value?: string | null) {
  if (!value) return value;
  return new Date(Date.parse(value) + 330 * 60000).toISOString().replace('Z', '+05:30');
}

export function loadCampaign(input: string) {
  const root = localPath(input);
  const parsed = manifest.safeParse(read(root, 'fixtures-manifest.json'));
  requireField(parsed.success, 'invalid_or_unsupported_manifest');
  const { campaignKey, pairs } = parsed.data;
  const accepted: Pair[] = [];
  const excluded: { id: number; reason: string }[] = [];
  const seen = new Set<string>();
  const keys = Object.keys(pairs).sort();
  for (const [i, key] of keys.entries()) {
    const id = i + 1;
    try {
      const row = z.record(z.string(), z.unknown()).parse(pairs[key]);
      requireField(row.status === 'COMPLETE', 'not_complete');
      requireField(row.trainAValid === true && row.trainBValid === true, 'invalid_train_flags');
      requireField(row.replayReady === true, 'not_replay_ready');
      const entry = identity.parse(row);
      const campaign = [entry.trainANumber, entry.trainBNumber, entry.interchangeStation].join('_');
      const canonical = campaign + '_' + entry.interchangeDate;
      requireField(!seen.has(canonical), 'duplicate_pair');
      requireField(key === canonical && key === entry.pairKey && campaign === campaignKey &&
        (entry.trainANumber !== entry.trainBNumber || entry.trainAStartDate !== entry.trainBStartDate),
        'pair_identity_mismatch');
      const a = leg(root, entry, true);
      const b = leg(root, entry, false);
      for (const [actual, expected] of [[a.observed, row.trainAObservedArrival], [b.observed, row.trainBObservedDeparture],
        [a.scheduled, row.trainAScheduledArrival], [b.scheduled, row.trainBScheduledDeparture]] as const) {
        requireField(typeof expected === 'string' && timestamp.safeParse(expected).success &&
          Date.parse(expected) === Date.parse(actual), 'manifest_time_mismatch');
      }
      const gapMs = Date.parse(b.observed) - Date.parse(a.observed);
      requireField(row.observedGapSeconds === Math.round(gapMs / 1000), 'gap_mismatch');
      accepted.push({ id, station: entry.interchangeStation, a, b, gapMs });
      seen.add(canonical);
    } catch (error) {
      excluded.push({ id, reason: error instanceof Exclusion ? error.message : 'malformed_or_unreadable_record' });
    }
  }
  return { root, accepted, excluded };
}
