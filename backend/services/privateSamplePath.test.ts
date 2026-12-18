import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveContainedPrivateSamplePath } from './privateSamplePath';

describe('backend/services/privateSamplePath', () => {
  it('resolves valid numeric train numbers including leading zeros inside baseDir and rejects traversal/invalid/missing paths', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fog-mode-path-'));
    try {
      const privateDir = path.join(tmpRoot, 'private');
      mkdirSync(privateDir, { recursive: true });

      const sample1 = path.join(privateDir, '12367_2026-12-10.json');
      const sampleLeadingZero = path.join(privateDir, '01234_2026-12-10.json');
      const outsideEscape = path.join(tmpRoot, 'x_2026-12-10.json');
      const dirMask = path.join(privateDir, '55555_2026-12-10.json');
      writeFileSync(sample1, '{"ok":true}', 'utf8');
      writeFileSync(sampleLeadingZero, '{"ok":true}', 'utf8');
      writeFileSync(outsideEscape, '{"escape":true}', 'utf8');
      mkdirSync(dirMask);

      const resolved1 = resolveContainedPrivateSamplePath(privateDir, '12367', '2026-12-10');
      expect(resolved1).not.toBeNull();
      expect(path.relative(realpathSync(privateDir), resolved1!)).toBe('12367_2026-12-10.json');

      const resolvedLeadingZero = resolveContainedPrivateSamplePath(
        privateDir,
        '01234',
        '2026-12-10'
      );
      expect(resolvedLeadingZero).not.toBeNull();
      expect(path.relative(realpathSync(privateDir), resolvedLeadingZero!)).toBe(
        '01234_2026-12-10.json'
      );

      for (const badTrain of [
        '../../../x',
        '..\\..\\x',
        '/abs',
        'C:\\x',
        '../x',
        '12/34',
        'abc12',
        '１２３６７',
        ' 12367',
        '',
      ]) {
        expect(resolveContainedPrivateSamplePath(privateDir, badTrain, '2026-12-10')).toBeNull();
      }

      expect(resolveContainedPrivateSamplePath(privateDir, '12367', '2026-1-1')).toBeNull();
      expect(resolveContainedPrivateSamplePath(privateDir, '99999', '2026-12-10')).toBeNull();
      expect(resolveContainedPrivateSamplePath(privateDir, '55555', '2026-12-10')).toBeNull();
      expect(resolveContainedPrivateSamplePath('', '12367', '2026-12-10')).toBeNull();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects a symlink inside the private folder pointing to a file outside it', (ctx) => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fog-mode-sym-'));
    try {
      const privateDir = path.join(tmpRoot, 'private');
      mkdirSync(privateDir, { recursive: true });
      const outsideFile = path.join(tmpRoot, 'outside.json');
      const symlinkTarget = path.join(privateDir, '12367_2026-12-10.json');
      writeFileSync(outsideFile, '{"secret":true}', 'utf8');

      try {
        symlinkSync(outsideFile, symlinkTarget, 'file');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES') {
          ctx.skip(`OS denied file symlink creation (${code}) without elevated privilege`);
          return;
        }
        throw err;
      }

      expect(resolveContainedPrivateSamplePath(privateDir, '12367', '2026-12-10')).toBeNull();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
