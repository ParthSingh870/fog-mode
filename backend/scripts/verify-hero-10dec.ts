import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildExplanation, evaluate } from '../../shared/engine';
import { normaliseRailRadarResponse } from '../services/normaliser';

const PRIVATE_DIR = path.resolve(process.cwd(), 'backend/samples/private');

function loadRecordedSnapshot(fileName: string) {
  const raw = JSON.parse(readFileSync(path.join(PRIVATE_DIR, fileName), 'utf8')) as unknown;
  return normaliseRailRadarResponse(raw, {
    label: 'RECORDED',
    source: 'recorded',
    fetchedAt: '2026-12-10T18:10:00+05:30',
  });
}

function run(): void {
  const trainA = loadRecordedSnapshot('12367_2026-12-10.json');
  const trainB = loadRecordedSnapshot('20801_2026-12-10.json');

  const evaluatedAt = '2026-12-10T17:27:48+05:30';
  const profiles = [25, 35, 45] as const;

  console.log('=== Historical Retrospective Verification (RECORDED, 2026-12-10, 12367 -> 20801 @ PNBE) ===');
  console.log('Note: Retrospective evaluation from observed timestamps; not live predictions.');

  const expectedByProfile: Record<number, { level: string; naiveLevel: string }> = {
    25: { level: 'WATCH', naiveLevel: 'CRITICAL' },
    35: { level: 'AT_RISK', naiveLevel: 'CRITICAL' },
    45: { level: 'CRITICAL', naiveLevel: 'CRITICAL' },
  };

  for (const requiredTransferMinutes of profiles) {
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes,
      now: evaluatedAt,
      mode: 'retrospective',
    });
    const explanation = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes,
      evaluation: res,
    });

    const availableSeconds =
      res.availableMinutes !== undefined ? Math.round(res.availableMinutes * 60) : undefined;
    const expected = expectedByProfile[requiredTransferMinutes]!;
    if (
      res.dataLabel !== 'RECORDED' ||
      availableSeconds !== 2455 ||
      res.level !== expected.level ||
      res.naiveLevel !== expected.naiveLevel
    ) {
      throw new Error(
        `Hero 10-Dec verification mismatch for ${requiredTransferMinutes}m: availableSeconds=${availableSeconds}, level=${res.level}, naiveLevel=${res.naiveLevel}, label=${res.dataLabel}`
      );
    }

    console.log(
      JSON.stringify({
        label: res.dataLabel,
        mode: 'retrospective',
        requiredTransferMinutes,
        availableSeconds,
        marginMinutes: res.marginMinutes,
        totalBufferMinutes: res.totalBufferMinutes,
        pessimisticMarginMinutes: res.pessimisticMarginMinutes,
        level: res.level,
        naiveAvailableMinutes: res.naiveAvailableMinutes,
        naiveLevel: res.naiveLevel,
        reasons: res.reasons,
        en: explanation.en,
      })
    );
  }
}

run();
