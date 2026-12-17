import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluate } from '../../shared/engine';
import { normaliseRailRadarResponse } from '../services/normaliser';

const privateDir = path.resolve(process.cwd(), 'backend/samples/private');
const fileA = path.join(privateDir, '12367_2026-12-10.json');
const fileB = path.join(privateDir, '20801_2026-12-10.json');
const hasHeroSamples = existsSync(fileA) && existsSync(fileB);

describe.runIf(hasHeroSamples)(
  '10 Dec 2026 recorded historical hero journey (12367 -> 20801 @ PNBE)',
  () => {
    const load = (filePath: string) =>
      normaliseRailRadarResponse(JSON.parse(readFileSync(filePath, 'utf8')) as unknown, {
        label: 'RECORDED',
        source: 'recorded',
        fetchedAt: '2026-12-10T18:10:00+05:30',
      });

    it('produces WATCH/AT_RISK/CRITICAL for 25/35/45 min and naive CRITICAL for 25 min', () => {
      const trainA = load(fileA);
      const trainB = load(fileB);
      const now = '2026-12-10T17:27:48+05:30';

      const r25 = evaluate({
        trainA,
        trainB,
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 25,
        now,
        mode: 'retrospective',
      });
      const r35 = evaluate({
        trainA,
        trainB,
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 35,
        now,
        mode: 'retrospective',
      });
      const r45 = evaluate({
        trainA,
        trainB,
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 45,
        now,
        mode: 'retrospective',
      });

      expect(r25.dataLabel).toBe('RECORDED');
      expect(Math.round((r25.availableMinutes ?? 0) * 60)).toBe(2455);
      expect(r25.totalBufferMinutes).toBe(0);
      expect(r25.level).toBe('WATCH');
      expect(r25.naiveLevel).toBe('CRITICAL');

      expect(r35.level).toBe('AT_RISK');
      expect(r45.level).toBe('CRITICAL');
    });
  }
);
