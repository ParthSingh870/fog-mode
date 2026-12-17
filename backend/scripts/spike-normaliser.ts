import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normaliseRailRadarResponse } from '../services/normaliser';

const SAMPLES = [
  '12367_2026-12-10.json',
  '20801_2026-12-10.json',
  '12309_2026-12-10.json',
] as const;

const SAMPLE_DIR = path.resolve(process.cwd(), 'backend/samples/private');

function run(): void {
  const snapshots = SAMPLES.map((fileName) => {
    const rawText = readFileSync(path.join(SAMPLE_DIR, fileName), 'utf8');
    const rawJson = JSON.parse(rawText) as unknown;
    return normaliseRailRadarResponse(rawJson, {
      label: 'RECORDED',
      source: 'recorded',
      fetchedAt: '2026-12-10T18:10:00+05:30',
    });
  });

  for (const snap of snapshots) {
    const pnbe = snap.calls.find((c) => c.stationCode === 'PNBE');
    console.log(
      JSON.stringify({
        trainNumber: snap.trainNumber,
        startDate: snap.startDate,
        label: snap.label,
        haltCount: snap.calls.length,
        sourceUpdatedAt: snap.sourceUpdatedAt,
        pnbe: pnbe
          ? {
              scheduledArrival: pnbe.scheduledArrival,
              arrival: pnbe.arrival,
              scheduledDeparture: pnbe.scheduledDeparture,
              departure: pnbe.departure,
              platform: pnbe.platform,
              reportedDelayMinutes: pnbe.reportedDelayMinutes,
            }
          : null,
      })
    );
  }

  const snapA = snapshots[0];
  const snapB = snapshots[1];
  const arrA = snapA?.calls.find((c) => c.stationCode === 'PNBE')?.arrival?.at;
  const depB = snapB?.calls.find((c) => c.stationCode === 'PNBE')?.departure?.at;
  if (arrA && depB) {
    const gapSeconds = Math.round((Date.parse(depB) - Date.parse(arrA)) / 1000);
    console.log(`Derived PNBE observed gap (12367 arr -> 20801 dep): ${gapSeconds}s`);
  }
}

run();
