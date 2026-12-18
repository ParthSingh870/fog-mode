import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { rankAlternatives } from '../../shared/engine';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { RecordedAlternativesProvider } from '../services/alternativesProviders';
import { getJourneyAlternatives } from '../services/alternativesService';
import { createJourney } from '../services/journeyService';
import { normaliseTrainsBetweenResponse } from '../services/trainsBetweenNormaliser';

const privateDir = path.resolve(process.cwd(), 'backend/samples/private');
const sample12367 = path.join(privateDir, '12367_2026-12-10.json');
const sample20801 = path.join(privateDir, '20801_2026-12-10.json');
const sample12309 = path.join(privateDir, '12309_2026-12-10.json');
const manifestFile = path.join(privateDir, 'alternatives-recorded.json');
const hasPrivateAltSamples =
  existsSync(sample12367) &&
  existsSync(sample20801) &&
  existsSync(sample12309) &&
  existsSync(manifestFile);

describe.runIf(hasPrivateAltSamples)(
  '10 Dec 2026 recorded private alternatives (12367 -> 20801 @ PNBE -> NDLS)',
  () => {
    it('ranks 12309 as SAFE (~105.0 min margin) for 25 min transfer and SAFE (~85.0 min) for 45 min transfer', async () => {
      const repos = createInMemoryRepos();
      const created = await createJourney(
        {
          trainANumber: '12367',
          trainADate: '2026-12-10',
          trainBNumber: '20801',
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
          destinationStation: 'NDLS',
          profilePreset: 'luggage',
          dataMode: 'RECORDED',
        },
        repos,
        { nowIso: '2026-12-10T17:27:48+05:30' }
      );
      const journey = (await repos.journeys.getById(created.journeyId))!;

      const provider = new RecordedAlternativesProvider({
        samplesDir: privateDir,
        manifestPath: manifestFile,
        allowLocalRecordedFallback: true,
        profile: 'demo',
      });

      const r25 = await getJourneyAlternatives(journey, repos, {
        nowIso: '2026-12-10T17:27:48+05:30',
        allowLocalRecordedFallback: true,
        privateSamplesDir: privateDir,
        alternativesProviders: { RECORDED: provider },
      });

      expect(r25.availability).toBe('OK');
      expect(r25.dataLabel).toBe('RECORDED');
      expect(r25.retrospective).toBe(true);
      const t12309_25 = r25.alternatives.find((a) => a.trainNumber === '12309');
      expect(t12309_25).toBeDefined();
      expect(t12309_25!.marginTier).toBe('SAFE');
      expect(t12309_25!.marginMinutes).toBe(105.03);

      // Same historical journey with 45 min (extra_mobility) transfer: 7802s gap - 2700s = 5102s (~85.03 min)
      const created45 = await createJourney(
        {
          trainANumber: '12367',
          trainADate: '2026-12-10',
          trainBNumber: '20801',
          trainBDate: '2026-12-10',
          interchangeStation: 'PNBE',
          destinationStation: 'NDLS',
          profilePreset: 'extra_mobility',
          dataMode: 'RECORDED',
        },
        repos,
        { nowIso: '2026-12-10T17:27:48+05:30' }
      );
      const journey45 = (await repos.journeys.getById(created45.journeyId))!;
      const r45 = await getJourneyAlternatives(journey45, repos, {
        nowIso: '2026-12-10T17:27:48+05:30',
        allowLocalRecordedFallback: true,
        privateSamplesDir: privateDir,
        alternativesProviders: { RECORDED: provider },
      });
      expect(r45.availability).toBe('OK');
      const t12309_45 = r45.alternatives.find((a) => a.trainNumber === '12309');
      expect(t12309_45).toBeDefined();
      expect(t12309_45!.marginTier).toBe('SAFE');
      expect(t12309_45!.marginMinutes).toBe(85.03);
      const gapSeconds = Math.round(
        (Date.parse(t12309_45!.departureAt) - Date.parse(r45.basis!.anchorAt)) / 1000
      );
      expect(gapSeconds).toBe(7802);
      expect(gapSeconds - 25 * 60).toBe(6302);
      expect(gapSeconds - 45 * 60).toBe(5102);
    });
  }
);

const betweenSampleFile = path.join(
  privateDir,
  'trains-between_PNBE_NDLS_2026-12-18_livetrue.json'
);
const hasBetweenSample = existsSync(betweenSampleFile);

describe.runIf(hasBetweenSample)(
  '18 Dec 2026 captured /v1/trains/between sample (PNBE -> NDLS)',
  () => {
    it('normalises all 9 captured trains conservatively, converts day offsets/IST dates, and excludes departed & not-running from recommendations', () => {
      const rawJson = JSON.parse(readFileSync(betweenSampleFile, 'utf8')) as unknown;
      const sampleNowIso = '2026-12-18T15:00:00+05:30';

      const { candidates, stats } = normaliseTrainsBetweenResponse(rawJson, {
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: sampleNowIso,
      });

      expect(stats.rawTrainCount).toBe(9);
      expect(stats.notRunningCount).toBe(5);
      expect(stats.departedCount).toBe(1);
      expect(stats.timingUnavailableCount).toBe(2);
      expect(stats.invalidRowCount).toBe(0);
      expect(stats.liveTypeCounts).toEqual({
        departed: 1,
        'at-station': 1,
        upcoming: 2,
        'not-running': 5,
      });

      // Every emitted non-departed candidate has a valid PNBE->NDLS route and valid ISO timestamp
      for (const c of candidates) {
        expect(c.fromStation).toBe('PNBE');
        expect(c.toStation).toBe('NDLS');
        expect(c.dataLabel).toBe('LIVE');
        expect(c.departureAt).toMatch(/\+05:30$/);
        if (c.arrivalAtDestination) {
          expect(Date.parse(c.arrivalAtDestination)).toBeGreaterThan(Date.parse(c.departureAt));
        }
      }

      const ranked = rankAlternatives({
        candidates,
        nowIso: sampleNowIso,
        requiredTransferMinutes: 25,
        fromStation: 'PNBE',
        toStation: 'NDLS',
        excludeTrainNumbers: ['12367', '20801'],
        dataLabel: 'LIVE',
        retrospective: false,
      });

      // Excluded 1 departed + 5 not-running; no departed or non-feasible train appears in ranked alternatives
      expect(ranked.counts.departedOrCancelled).toBe(1);
      expect(ranked.alternatives.length).toBeGreaterThanOrEqual(1);
      for (const alt of ranked.alternatives) {
        expect(alt.marginMinutes).toBeGreaterThanOrEqual(0);
        expect(alt.dataLabel).toBe('LIVE');
      }
    });

    it('reproduces conservative zero-eligible behaviour at 17:50 IST on the captured PNBE -> NDLS sample', () => {
      const rawJson = JSON.parse(readFileSync(betweenSampleFile, 'utf8')) as unknown;
      const eveningNowIso = '2026-12-18T17:50:00+05:30';

      const { candidates, stats } = normaliseTrainsBetweenResponse(rawJson, {
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: eveningNowIso,
      });

      expect(stats.rawTrainCount).toBe(9);
      expect(stats.notRunningCount).toBe(5);
      expect(stats.departedCount).toBe(1);
      expect(stats.timingUnavailableCount).toBe(3);
      expect(candidates).toHaveLength(1);

      const ranked = rankAlternatives({
        candidates,
        nowIso: eveningNowIso,
        requiredTransferMinutes: 25,
        fromStation: 'PNBE',
        toStation: 'NDLS',
        excludeTrainNumbers: ['12367', '20801'],
        dataLabel: 'LIVE',
        retrospective: false,
      });

      expect(ranked.counts.candidates).toBe(1);
      expect(ranked.counts.departedOrCancelled).toBe(1);
      expect(ranked.alternatives).toHaveLength(0);
    });
  }
);
