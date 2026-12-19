import { pathToFileURL } from 'node:url';
import {
  inspectProofStatus,
  PROOF_STATUS_EXIT_CODES,
  type ProofReadinessState,
} from '../backend/services/proofStatus';
import { redactTelegramSecrets } from '../backend/services/telegramConfig';

const READINESS_ORDER: Record<ProofReadinessState, number> = {
  OFFLINE_READY: 0,
  INFRASTRUCTURE_READY: 1,
  LIVE_READY: 2,
  MONITORING_ACTIVE: 3,
};

export interface ParsedProofStatusArgs {
  json: boolean;
  tableName?: string;
  requireState?: ProofReadinessState;
}

export function parseProofStatusArgs(argv: string[]): ParsedProofStatusArgs {
  let json = false;
  let tableName: string | undefined;
  let requireState: ProofReadinessState | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = (argv[i] ?? '').trim();
    const next = argv[i + 1];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--table' && next !== undefined) {
      tableName = next.trim();
      i++;
    } else if (arg === '--require' && next !== undefined) {
      const upper = next.trim().toUpperCase();
      if (
        upper !== 'OFFLINE_READY' &&
        upper !== 'INFRASTRUCTURE_READY' &&
        upper !== 'LIVE_READY' &&
        upper !== 'MONITORING_ACTIVE'
      ) {
        throw new Error(`Invalid --require state "${next}".`);
      }
      requireState = upper;
      i++;
    } else if (arg.length > 0) {
      throw new Error(`Unknown argument "${arg}". Usage: npm run proof:status [-- --json] [--table FogMode] [--require INFRASTRUCTURE_READY|LIVE_READY|MONITORING_ACTIVE]`);
    }
  }

  return { json, tableName, requireState };
}

export function evaluateStatusExitCode(
  actualExitCode: number,
  actualReadiness: ProofReadinessState,
  requireState?: ProofReadinessState
): number {
  if (actualExitCode !== PROOF_STATUS_EXIT_CODES.OK) {
    return actualExitCode;
  }
  if (requireState && READINESS_ORDER[actualReadiness] < READINESS_ORDER[requireState]) {
    return PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE;
  }
  return PROOF_STATUS_EXIT_CODES.OK;
}

async function main(): Promise<void> {
  const args = parseProofStatusArgs(process.argv.slice(2));
  const report = await inspectProofStatus({ tableName: args.tableName });
  const finalExit = evaluateStatusExitCode(report.exitCode, report.readiness, args.requireState);

  if (args.json) {
    console.log(JSON.stringify({ ...report, exitCode: finalExit }, null, 2));
  } else {
    console.log(JSON.stringify({ ...report, exitCode: finalExit }, null, 2));
  }

  process.exitCode = finalExit;
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(entryArg).href) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Proof status failed:', redactTelegramSecrets(msg));
    process.exit(PROOF_STATUS_EXIT_CODES.SAFETY_FAILURE);
  });
}
