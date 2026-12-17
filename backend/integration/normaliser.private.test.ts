import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normaliseRailRadarResponse } from '../services/normaliser';

const privateDir = path.resolve(process.cwd(), 'backend/samples/private');
const privateFiles = [
  '12367_2026-12-10.json',
  '20801_2026-12-10.json',
  '12309_2026-12-10.json',
];
const hasPrivateSamples = privateFiles.every((f) => existsSync(path.join(privateDir, f)));

describe.runIf(hasPrivateSamples)(
  'normaliseRailRadarResponse (private 2026-12-10 integration samples)',
  () => {
    it('parses all three samples and yields the 40m55s observed PNBE gap', () => {
      const load = (file: string) =>
        normaliseRailRadarResponse(
          JSON.parse(readFileSync(path.join(privateDir, file), 'utf8')) as unknown,
          {
            label: 'RECORDED',
            source: 'recorded',
            fetchedAt: '2026-12-10T18:10:00+05:30',
          }
        );

      const s12367 = load('12367_2026-12-10.json');
      const s20801 = load('20801_2026-12-10.json');
      const s12309 = load('12309_2026-12-10.json');

      expect(s12367.trainNumber).toBe('12367');
      expect(s20801.trainNumber).toBe('20801');
      expect(s12309.trainNumber).toBe('12309');

      const pnbeA = s12367.calls.find((c) => c.stationCode === 'PNBE');
      const pnbeB = s20801.calls.find((c) => c.stationCode === 'PNBE');
      const pnbeAlt = s12309.calls.find((c) => c.stationCode === 'PNBE');

      expect(pnbeA?.arrival?.provenance).toBe('observed');
      expect(pnbeB?.departure?.provenance).toBe('observed');
      expect(pnbeAlt?.departure?.provenance).toBe('observed');

      // Train 20801 PNBE separate arrival vs departure delay fields & calculated delays
      expect(pnbeB?.reportedArrivalDelayMinutes).toBe(25);
      expect(pnbeB?.reportedDepartureDelayMinutes).toBe(41);
      const arrDelaySec20801 = Math.round(
        (Date.parse(pnbeB!.arrival!.at) - Date.parse(pnbeB!.scheduledArrival!)) / 1000
      );
      const depDelaySec20801 = Math.round(
        (Date.parse(pnbeB!.departure!.at) - Date.parse(pnbeB!.scheduledDeparture!)) / 1000
      );
      expect(arrDelaySec20801).toBe(26 * 60 + 35); // 26m 35s
      expect(depDelaySec20801).toBe(38 * 60 + 43); // 38m 43s

      const gapSeconds = Math.round(
        (Date.parse(pnbeB!.departure!.at) - Date.parse(pnbeA!.arrival!.at)) / 1000
      );
      expect(gapSeconds).toBe(2455); // 40 min 55 s
    });
  }
);
