import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { historical, modelPair, privateMarkdown, writeHistorical } from '../dev/backtest/historical';
import { loadCampaign } from '../dev/backtest/collector';
import { replay } from '../src/replay/engine';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fog-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'synthetic');
  const output = path.join(dir, 'reports');
  mkdirSync(input);
  const save = (name: string, value: unknown) => writeFileSync(path.join(input, name), JSON.stringify(value));
  const campaignKey = '99001_99002_XY';
  const manifest = { schemaVersion: 1, campaignKey, updatedAt: '2026-06-10T00:00:00Z',
    campaignCap: 40, campaignHttpAttemptsUsed: 4, failedTrainKeys: [], pairs: {} as Record<string, unknown> };
  const commit = () => save('fixtures-manifest.json', manifest);
  function add(day = 1, gap = 25) {
    const date = '2026-06-0' + day;
    const at = (hm: string) => date + 'T' + hm + ':00+05:30';
    const pairKey = campaignKey + '_' + date;
    const a = { success: true, data: { trainNumber: '99001', startDate: date, status: 'completed',
      route: [{ stationCode: 'AX', actualDeparture: at('23:30'), scheduledDeparture: at('23:26') },
        { stationCode: 'XY', scheduledArrival: at('23:45'), actualArrival: at('23:55'),
          predictedArrival: at('23:00') }] } };
    const b = { success: true, data: { trainNumber: '99002', startDate: date,
      route: [{ stationCode: 'BX', actualDeparture: at('23:31'), scheduledDeparture: at('23:29') },
        { stationCode: 'XY', scheduledDeparture: at('23:59'),
          actualDeparture: new Date(Date.parse(at('23:55')) + gap * 60000).toISOString() }] } };
    const row = { pairKey, interchangeDate: date, interchangeStation: 'XY', status: 'COMPLETE',
      trainANumber: '99001', trainBNumber: '99002', trainAStartDate: date, trainBStartDate: date,
      trainAFile: '99001_' + date + '.json', trainBFile: '99002_' + date + '.json',
      updatedAt: manifest.updatedAt, trainAValid: true, trainBValid: true, replayReady: true,
      trainAScheduledArrival: at('23:45'), trainAObservedArrival: at('23:55'),
      trainBScheduledDeparture: at('23:59'), trainBObservedDeparture: b.data.route[1]!.actualDeparture,
      observedGapSeconds: gap * 60 };
    save(row.trainAFile, a);
    save(row.trainBFile, b);
    manifest.pairs[pairKey] = row;
    commit();
    return { row, a, b, at };
  }
  return { input, output, manifest, commit, add, save };
}

test('collector v1: observed equality, midnight rollover, negative gaps and correlated profiles', t => {
  const f = fixture(t);
  f.add();
  f.add(2, -4);
  const r = historical(f.input);
  assert.deepEqual([r.totalPairs,r.acceptedPairs,r.uniqueTrainPairs,r.cases,r.feasible,r.infeasible,r.exact],
    [2,2,1,10,2,8,1]);
  assert.deepEqual(r.gapSeconds.sorted, [-240,1500]);
  assert.equal(r.outcomes[1]!.rate, 0.5);
  assert.equal(historical(f.input, 'normal,luggage,senior,extra_mobility').cases, 8);
  for (const bad of ['normal,normal', '', 'custom']) assert.throws(() => historical(f.input, bad));
  assert.equal(r.reconstruction, null);
  assert.equal(r.archivedForecastMetrics, null);
  assert.equal(r.actualAvailabilityTimes, null);
  assert.equal(r.legsWithFinalSourceTimestamp, 0);
  assert.equal(r.providerRequests, 0);
  assert.deepEqual(r, historical(f.input));
  assert.doesNotMatch(JSON.stringify(r) + privateMarkdown(r), /99001|99002|2026-06/);
});

test('reject unsupported versions and incomplete, invalid, duplicate or mismatched pairs', t => {
  const f = fixture(t);
  const { row } = f.add();
  f.manifest.pairs.zz = row;
  f.add(2).row.replayReady = false;
  f.add(3).row.status = 'PARTIAL_A_ONLY';
  f.add(4).row.trainBValid = false;
  f.add(5).row.observedGapSeconds++;
  f.add(6).row.trainAObservedArrival = '2026-06-06T20:10:00Z';
  f.add(7).row.interchangeStation = 'ZZ';
  f.commit();
  assert.deepEqual(historical(f.input).excluded.map(x => x.reason), ['not_replay_ready', 'not_complete',
    'invalid_train_flags', 'gap_mismatch', 'manifest_time_mismatch', 'pair_identity_mismatch', 'duplicate_pair']);
  f.manifest.schemaVersion = 2;
  f.commit();
  assert.throws(() => historical(f.input), /unsupported_manifest/);
});

test('reject invalid calendar dates, missing actuals, cancelled trains, wrong run and missing file', t => {
  const f = fixture(t);
  const { row, a } = f.add();
  const target = a.data.route[1]!;
  for (const value of ['2026-02-30T23:55:00+05:30', '2026-06-01T23:55:00', '2026-06-01T24:00:00Z', '']) {
    f.save(row.trainAFile, { success: true, data: { ...a.data, route: [a.data.route[0], { ...target, actualArrival: value }] } });
    assert.equal(historical(f.input).acceptedPairs, 0);
  }
  for (const change of [{ startDate: '2026-05-31' }, { trainNumber: '99888' }, { status: 'CANCELLED' },
    { route: [{...target, scheduledArrival: undefined}] }, { route: [{...target, stationCode: 'XZ'}] },
    { route: [{...target, provenance: 'predicted'}] }, { route: [target,target] }]) {
    f.save(row.trainAFile, { success: true, data: { ...a.data, ...change } });
    assert.equal(historical(f.input).acceptedPairs, 0);
  }
  rmSync(path.join(f.input, row.trainAFile));
  const r = historical(f.input);
  assert.equal(r.excluded[0]!.reason, 'missing_file');
  assert.equal(r.outcomes[0]!.rate, null);
});

test('private IO: reject traversal, linked directories, public destinations and overwrites', t => {
  const f = fixture(t);
  const { row } = f.add();
  const name = row.trainAFile;
  row.trainAFile = '../' + name;
  f.commit();
  assert.equal(historical(f.input).excluded[0]!.reason, 'unsafe_or_wrong_filename');
  row.trainAFile = name;
  f.commit();
  const link = f.output + '-junction';
  symlinkSync(f.input, link, 'junction');
  assert.throws(() => historical(link), /unsafe_path/);
  assert.throws(() => writeHistorical(f.input, path.join(link, 'private')));
  for (const dest of [path.join(f.input,'reports'),path.resolve('public/private'),path.resolve('backtest/private')])
    assert.throws(() => writeHistorical(f.input, dest));
  const r = writeHistorical(f.input, f.output);
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.output,'results.private.json'),'utf8')), r);
  assert.equal(readFileSync(path.join(f.output,'results.private.md'),'utf8'), privateMarkdown(r));
  assert.throws(() => writeHistorical(f.input, f.output));
  const target = path.join(f.input, name);
  rmSync(target);
  symlinkSync(f.output, target, 'junction');
  assert.equal(historical(f.input).excluded[0]!.reason, 'unsafe_path');
});

test('assumption-only model: forecasts and held-out actuals cannot change earlier decisions', t => {
  const f = fixture(t);
  const { row, a, at } = f.add();
  const item = modelPair(loadCampaign(f.input).accepted[0]!);
  assert.ok(typeof item !== 'string');
  const frames = replay(item.scenario, { profilePreset: 'luggage' }, { now: () => at('23:29') });
  assert.ok(frames.every(frame => !frame.trainA && !frame.trainB));
  const later = replay(item.scenario, { profilePreset: 'luggage' }, { now: () => item.cutoff });
  assert.equal(later.at(-1)!.fogMode.etaA?.provenance, 'derived');
  assert.equal(later.at(-1)!.fogMode.etaA?.at, new Date(at('23:49')).toISOString());
  const report = historical(f.input, undefined, true);
  const c = report.reconstruction!.comparison!;
  assert.equal(c.decisions.length, 4);
  assert.equal(c.cases, 5);
  assert.equal(report.archivedForecastMetrics, null);
  a.data.route[1]!.predictedArrival = at('23:58');
  a.data.route[1]!.actualArrival = row.trainAObservedArrival = at('23:50');
  row.observedGapSeconds += 300;
  f.save(row.trainAFile, a);
  f.commit();
  const changed = historical(f.input, undefined, true).reconstruction!.comparison!;
  assert.deepEqual(changed.firstActionable, c.firstActionable);
  assert.notEqual(changed.feasible, c.feasible);
  const { row: other, b } = f.add(2);
  b.data.route.shift();
  f.save(other.trainBFile, b);
  assert.equal(historical(f.input, undefined, true).reconstruction!.skipped[0]!.reason, 'no_paired_upstream_event_in_window');
});

test('offline CLI accepts explicit paths and reports bad input without diagnostics or contents', t => {
  const f = fixture(t);
  f.add();
  const run = () => spawnSync(process.execPath, ['--import','tsx','frontend/dev/backtest/historical-cli.ts',
    '--input', f.input, '--output', f.output, '--profiles', 'normal,luggage,senior,extra_mobility',
    '--reconstruct'], { cwd: new URL('../../', import.meta.url), encoding:'utf8', timeout: 10000 });
  const ok = run();
  assert.equal(ok.status, 0);
  assert.ok(existsSync(path.join(f.output, 'results.private.md')));
  f.save('fixtures-manifest.json', { privateMarker: 'do-not-print' });
  const failure = run();
  assert.equal(failure.status, 1);
  assert.ok(!failure.stderr.includes(f.input) && !failure.stderr.includes('do-not-print'));
});

test('literal duplicate manifest keys cannot silently replace a journey', t => {
  const f = fixture(t);
  const { row } = f.add();
  const item = JSON.stringify(row.pairKey) + ':' + JSON.stringify(row);
  writeFileSync(path.join(f.input, 'fixtures-manifest.json'),
    JSON.stringify(f.manifest).replace(item, item + ',' + item));
  assert.throws(() => historical(f.input), /duplicate_json_member/);
});

test('an early interchange remains in outcomes, not a shortened decision window', t => {
  const f = fixture(t);
  const { row, a, at } = f.add();
  a.data.route[1]!.actualArrival = row.trainAObservedArrival = at('23:40');
  row.observedGapSeconds += 15 * 60;
  f.save(row.trainAFile, a);
  f.commit();
  const r = historical(f.input, 'luggage', true);
  assert.equal(r.feasible, 1);
  assert.equal(r.reconstruction!.comparison, null);
  assert.equal(r.reconstruction!.skipped[0]!.reason, 'event_by_fixed_cutoff');
  assert.match(privateMarkdown(r), /Comparison unavailable/);
});
