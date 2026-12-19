import type { RiskHistoryEntry } from '../../shared/types';

/**
 * Legacy pre-B7.6 rejection decision reasons written before `assessmentDisposition`
 * existed. Legitimate silent, pending-confirmation, or accepted cached evaluations
 * (e.g. `STEADY_*`, `AWAITING_*`, `CACHED_READ_NO_CONFIRMATION`, `CACHED_READ_NO_RECOVERY`)
 * are intentionally excluded so they remain visible.
 */
const LEGACY_REJECTED_DECISION_REASONS = new Set<string>([
  'CACHED_READ_NO_CLEARANCE',
  'CACHED_READ_NO_ESTIMATED_MISS',
]);

export function isRejectedHistoryEntry(entry: RiskHistoryEntry): boolean {
  if (entry.assessmentDisposition === 'REJECTED') {
    return true;
  }
  if (entry.assessmentDisposition === 'ACCEPTED') {
    return false;
  }
  return LEGACY_REJECTED_DECISION_REASONS.has(entry.decisionReason);
}

export function encodeRiskCursor(sk: string): string {
  return Buffer.from(JSON.stringify({ sk }), 'utf8').toString('base64url');
}

export function decodeRiskCursor(cursor: string | undefined): string | undefined {
  if (!cursor || !cursor.trim()) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      sk?: unknown;
    };
    if (typeof parsed.sk === 'string' && parsed.sk.startsWith('RISK#')) {
      return parsed.sk;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
