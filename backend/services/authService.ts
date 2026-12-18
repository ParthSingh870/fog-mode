import { createHash, timingSafeEqual } from 'node:crypto';
import type { Journey } from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';

export class JourneyUnauthorizedError extends Error {
  constructor(message = 'Missing or invalid journey token') {
    super(message);
    this.name = 'JourneyUnauthorizedError';
  }
}

export function hashJourneyToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Extracts a journey bearer token strictly from HTTP headers
 * (`Authorization: Bearer <token>` or `X-Journey-Token: <token>`).
 * Query string tokens (e.g. `?token=...`) are intentionally ignored for security.
 */
export function extractJourneyTokenFromHeaders(
  headers?: Record<string, string | undefined> | null
): string | null {
  if (!headers) return null;

  let authHeader: string | undefined;
  let journeyHeader: string | undefined;

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.toLowerCase();
    if (key === 'authorization') {
      authHeader = rawVal.trim();
    } else if (key === 'x-journey-token') {
      journeyHeader = rawVal.trim();
    }
  }

  if (journeyHeader && journeyHeader.length > 0) {
    return journeyHeader;
  }

  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match && match[1] && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  return null;
}

/**
 * Constant-time SHA-256 comparison against stored `tokenHash`.
 */
export function verifyJourneyToken(rawToken: string, expectedTokenHash: string): boolean {
  if (!rawToken || !expectedTokenHash) return false;
  const candidateHash = hashJourneyToken(rawToken);
  const a = Buffer.from(candidateHash, 'utf8');
  const b = Buffer.from(expectedTokenHash, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function authenticateJourneyRequest(
  journeyId: string,
  headers: Record<string, string | undefined> | null | undefined,
  repos: RepoBundle,
  notFoundFactory: (id: string) => Error
): Promise<Journey> {
  const cleanId = journeyId.trim();
  const journey = await repos.journeys.getById(cleanId);
  if (!journey) {
    throw notFoundFactory(cleanId);
  }

  const rawToken = extractJourneyTokenFromHeaders(headers);
  if (!rawToken || !verifyJourneyToken(rawToken, journey.tokenHash)) {
    throw new JourneyUnauthorizedError();
  }

  return journey;
}
