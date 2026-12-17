export class PollerLeaseLostError extends Error {
  constructor(message = 'Telegram poller lease lost or expired.') {
    super(message);
    this.name = 'PollerLeaseLostError';
  }
}

/**
 * Normalizes any valid ISO-8601 timestamp into canonical UTC ISO (`YYYY-MM-DDTHH:mm:ss.sssZ`)
 * so DynamoDB string range queries and ConditionExpressions compare chronologically.
 */
export function toUtcIso(iso: string): string {
  const ms = Date.parse(iso.trim());
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO timestamp: "${iso}"`);
  }
  return new Date(ms).toISOString();
}

/**
 * Resolves the active API budget cycle key (`YYYY-MM-DD` start date of the current cycle).
 * Does not assume the 1st of the calendar month; defaults to RailRadar's observed reset anchor
 * (`2027-01-14`, i.e., day 14 of each month) unless overridden via `resetDayOfMonth`.
 */
export function resolveBudgetCycleKey(nowIso: string, resetDayOfMonth = 14): string {
  const ms = Date.parse(nowIso.trim());
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO timestamp for budget cycle: "${nowIso}"`);
  }
  // Compute cycle date in IST (+05:30)
  const istMs = ms + 5.5 * 60 * 60 * 1000;
  const d = new Date(istMs);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth(); // 0-indexed
  const day = d.getUTCDate();

  const clampedResetDay = Math.max(1, Math.min(28, Math.floor(resetDayOfMonth)));
  if (day < clampedResetDay) {
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  }

  const mm = String(month + 1).padStart(2, '0');
  const dd = String(clampedResetDay).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}
