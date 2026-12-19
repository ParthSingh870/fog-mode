import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildExplanation,
  evaluate,
  evaluateNaiveAOnly,
} from '../../shared/engine';
import type {
  RiskEvaluation,
  RiskLevel,
  TrainSnapshot,
} from '../../shared/types';
import { validateCompletedHistoricalTrain } from './fixtureCollector';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';

export const HERO_EXPECTED_GAP_SECONDS = 2455;
export const HERO_FETCHED_AT_ISO = '2026-12-10T18:10:00+05:30';
export const HERO_EVAL_NOW_ISO = '2026-12-10T17:27:48+05:30';
export const HERO_DISCLAIMER =
  'Reconstructed from observed timestamps. Not recorded live predictions.';

const FORBIDDEN_PUBLIC_PREFIXES = [
  'frontend',
  'fixtures',
  'shared',
  'docs',
];

export interface RealHeroExportBundle {
  schemaVersion: 1;
  scenarioId: 'patna-2026-12-10-recorded';
  title: string;
  dataLabel: 'RECORDED';
  disclaimer: string;
  honestyNotice: string;
  interchangeStation: 'PNBE';
  interchangeDate: '2026-12-10';
  observedGapSeconds: number;
  evaluatedAt: string;
  trainA: TrainSnapshot;
  trainB: TrainSnapshot;
  alternativeTrain12309?: TrainSnapshot;
  retrospectiveOutcomes: Array<{
    requiredTransferMinutes: number;
    fogMode: RiskEvaluation;
    naiveAOnly: {
      level: RiskLevel;
      availableMinutes?: number;
    };
    explanationEn: string;
    explanationHinglish: string;
  }>;
  exportedAt: string;
}

export interface RealHeroExportSummary {
  scenarioId: string;
  dataLabel: 'RECORDED';
  interchangeStation: 'PNBE';
  interchangeDate: '2026-12-10';
  observedGapSeconds: number;
  outputFileName: string;
  outputPathRelative: string;
  trainAHalts: number;
  trainBHalts: number;
  includes12309: boolean;
  outcomes: Array<{
    requiredTransferMinutes: number;
    fogModeLevel: RiskLevel;
    naiveLevel: RiskLevel;
  }>;
}

function assertPrivateOutputPath(outputPath: string, rootDir: string): void {
  const resolvedOut = path.resolve(outputPath);
  const rel = path.relative(path.resolve(rootDir), resolvedOut);
  const segments = rel.split(path.sep).map((s) => s.toLowerCase());
  for (const forbidden of FORBIDDEN_PUBLIC_PREFIXES) {
    if (segments[0] === forbidden) {
      throw new Error(
        `Refusing to export private recorded hero inside public directory "${forbidden}/"`
      );
    }
  }
  const baseName = path.basename(resolvedOut).toLowerCase();
  const inPrivateSamples =
    segments[0] === 'backend' && segments[1] === 'samples' && segments[2] === 'private';
  const isPrivateSuffix = baseName.endsWith('.private.json');
  if (!inPrivateSamples && !isPrivateSuffix) {
    throw new Error(
      'Private hero export path must reside under backend/samples/private/ or end with .private.json'
    );
  }
}

function loadAndNormalise(filePath: string): TrainSnapshot {
  if (!existsSync(filePath)) {
    throw new Error(`Required private hero fixture not found: ${path.basename(filePath)}`);
  }
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  return normaliseRailRadarResponse(raw, {
    label: 'RECORDED',
    source: 'recorded',
    fetchedAt: HERO_FETCHED_AT_ISO,
  });
}

/**
 * Generates a gitignored, normalized local-only replay export for the 10 Dec 2026 PNBE hero journey
 * (12367 -> 20801 @ PNBE). Clearly separates RECORDED ground-truth observations from any downstream
 * as-of reconstruction without duplicating Nilesh's shared/replay engine.
 */
export function exportRealHeroBundle(options: {
  privateDir?: string;
  outputPath?: string;
  rootDir?: string;
  now?: () => Date;
  writeFile?: boolean;
} = {}): { bundle: RealHeroExportBundle; summary: RealHeroExportSummary } {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const privateDir = path.resolve(
    options.privateDir ?? path.join(rootDir, 'backend/samples/private')
  );
  const outputPath = path.resolve(
    options.outputPath ?? path.join(privateDir, 'hero-10dec-recorded.private.json')
  );

  assertPrivateOutputPath(outputPath, rootDir);

  const trainA = loadAndNormalise(path.join(privateDir, '12367_2026-12-10.json'));
  const trainB = loadAndNormalise(path.join(privateDir, '20801_2026-12-10.json'));

  const nowIso = toIstIso((options.now ? options.now() : new Date()).toISOString());
  const checkA = validateCompletedHistoricalTrain({
    snapshot: trainA,
    expectedTrainNumber: '12367',
    expectedStartDate: '2026-12-10',
    expectedInterchangeDate: '2026-12-10',
    interchangeStation: 'PNBE',
    role: 'A_ARRIVAL',
    nowIso,
  });
  const checkB = validateCompletedHistoricalTrain({
    snapshot: trainB,
    expectedTrainNumber: '20801',
    expectedStartDate: '2026-12-10',
    expectedInterchangeDate: '2026-12-10',
    interchangeStation: 'PNBE',
    role: 'B_DEPARTURE',
    nowIso,
  });

  if (!checkA.valid || !checkB.valid) {
    throw new Error(
      `Hero ground-truth validation failed: A=${checkA.reason ?? 'OK'}, B=${checkB.reason ?? 'OK'}`
    );
  }

  const observedGapSeconds = Math.round(
    (Date.parse(checkB.observedAt!) - Date.parse(checkA.observedAt!)) / 1000
  );
  if (observedGapSeconds !== HERO_EXPECTED_GAP_SECONDS) {
    throw new Error(
      `Expected observed PNBE gap of ${HERO_EXPECTED_GAP_SECONDS}s, got ${observedGapSeconds}s`
    );
  }

  const file12309 = path.join(privateDir, '12309_2026-12-10.json');
  const alternativeTrain12309 = existsSync(file12309)
    ? loadAndNormalise(file12309)
    : undefined;

  const profiles = [15, 25, 35, 45] as const;
  const retrospectiveOutcomes = profiles.map((requiredTransferMinutes) => {
    const fogMode = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes,
      now: HERO_EVAL_NOW_ISO,
      mode: 'retrospective',
    });
    const naiveRes = evaluateNaiveAOnly({
      etaAMs: Date.parse(checkA.observedAt!),
      scheduledDepartureBMinsOrIso: checkB.scheduledAt!,
      requiredTransferMinutes,
    });
    const exp = buildExplanation({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes,
      evaluation: fogMode,
    });
    const resolvedNaiveLevel: RiskLevel = fogMode.naiveLevel ?? naiveRes.naiveLevel ?? 'UNKNOWN';
    return {
      requiredTransferMinutes,
      fogMode,
      naiveAOnly: {
        level: resolvedNaiveLevel,
        availableMinutes: fogMode.naiveAvailableMinutes ?? naiveRes.naiveAvailableMinutes,
      },
      explanationEn: exp.en,
      explanationHinglish: exp.hinglish,
    };
  });

  const out25 = retrospectiveOutcomes.find((o) => o.requiredTransferMinutes === 25)!;
  const out35 = retrospectiveOutcomes.find((o) => o.requiredTransferMinutes === 35)!;
  const out45 = retrospectiveOutcomes.find((o) => o.requiredTransferMinutes === 45)!;
  if (
    out25.fogMode.level !== 'WATCH' ||
    out25.naiveAOnly.level !== 'CRITICAL' ||
    out35.fogMode.level !== 'AT_RISK' ||
    out45.fogMode.level !== 'CRITICAL'
  ) {
    throw new Error('Hero 10-Dec retrospective risk assertions failed.');
  }

  const bundle: RealHeroExportBundle = {
    schemaVersion: 1,
    scenarioId: 'patna-2026-12-10-recorded',
    title: '10 Dec 2026: 12367 -> 20801 at Patna Jn (PNBE)',
    dataLabel: 'RECORDED',
    disclaimer: HERO_DISCLAIMER,
    honestyNotice:
      'trainA and trainB contain RECORDED observed station timestamps from private samples; any frame-by-frame replay timeline constructed from them is an as-of reconstruction (provenance: derived), not archived live RailRadar predictions.',
    interchangeStation: 'PNBE',
    interchangeDate: '2026-12-10',
    observedGapSeconds,
    evaluatedAt: HERO_EVAL_NOW_ISO,
    trainA,
    trainB,
    ...(alternativeTrain12309 ? { alternativeTrain12309 } : {}),
    retrospectiveOutcomes,
    exportedAt: nowIso,
  };

  if (options.writeFile !== false) {
    mkdirSync(path.dirname(outputPath), { recursive: true });
    const tmp = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(bundle, null, 2), 'utf8');
    renameSync(tmp, outputPath);
  }

  const summary: RealHeroExportSummary = {
    scenarioId: bundle.scenarioId,
    dataLabel: 'RECORDED',
    interchangeStation: 'PNBE',
    interchangeDate: '2026-12-10',
    observedGapSeconds,
    outputFileName: path.basename(outputPath),
    outputPathRelative: path.relative(rootDir, outputPath).replace(/\\/g, '/'),
    trainAHalts: trainA.calls.length,
    trainBHalts: trainB.calls.length,
    includes12309: Boolean(alternativeTrain12309),
    outcomes: retrospectiveOutcomes.map((o) => ({
      requiredTransferMinutes: o.requiredTransferMinutes,
      fogModeLevel: o.fogMode.level,
      naiveLevel: o.naiveAOnly.level,
    })),
  };

  return { bundle, summary };
}
