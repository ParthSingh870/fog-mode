import { pathToFileURL } from 'node:url';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  B4_PROOF_MAX_CAP,
} from '../shared/types';
import {
  createDynamoClients,
  resolveSafeLocalDynamoEndpoint,
} from '../backend/repositories/dynamoClient';
import {
  DynamoBudgetRepo,
  DynamoProofCampaignRepo,
} from '../backend/repositories/dynamoRepo';
import {
  beginProofCampaign,
  endProofCampaign,
  resolveDefaultProofMetadataPath,
} from '../backend/services/proofCampaign';
import type { BudgetRepo, ProofCampaignRepo } from '../shared/types';

export interface ParsedProofControlArgs {
  action: 'begin' | 'end';
  cap: number;
  confirm: boolean;
  tableName: string;
  runId?: string;
  endReason?: string;
}

export interface ProofControlDeps {
  budgetRepo?: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  metadataPath?: string | null;
  now?: () => Date;
}

export function parseProofControlArgs(argv: string[]): ParsedProofControlArgs {
  const rawAction = (argv[0] ?? '').trim().toLowerCase();
  if (rawAction !== 'begin' && rawAction !== 'end') {
    throw new Error('Usage: npm run proof:begin -- --cap 40 --confirm  |  npm run proof:end -- --confirm');
  }

  let cap = B4_PROOF_MAX_CAP;
  let confirm = false;
  let tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
  let runId: string | undefined;
  let endReason: string | undefined;

  for (let i = 1; i < argv.length; i++) {
    const arg = (argv[i] ?? '').trim();
    const next = argv[i + 1];
    if (arg === '--cap' && next !== undefined) {
      cap = Number(next);
      i++;
    } else if (arg === '--confirm') {
      confirm = true;
    } else if (arg === '--table' && next !== undefined) {
      tableName = next.trim();
      i++;
    } else if (arg === '--run-id' || arg.startsWith('--run-id=')) {
      if (rawAction === 'begin') {
        throw new Error(
          'Refusing proof:begin with manual --run-id. Each proof:begin invocation must generate a fresh run ID automatically (use --run-id only with proof:end).'
        );
      }
      const value = arg.startsWith('--run-id=')
        ? arg.slice('--run-id='.length).trim()
        : next !== undefined
          ? next.trim()
          : '';
      if (!arg.startsWith('--run-id=') && next === undefined) {
        throw new Error('Missing value for --run-id.');
      }
      if (!value) {
        throw new Error('--run-id must be a non-empty string.');
      }
      runId = value;
      if (!arg.startsWith('--run-id=')) {
        i++;
      }
    } else if (arg === '--reason' && next !== undefined) {
      endReason = next.trim();
      i++;
    } else if (arg.length > 0) {
      throw new Error(`Unknown proof control argument "${arg}".`);
    }
  }

  if (!Number.isInteger(cap) || cap < 1 || cap > B4_PROOF_MAX_CAP) {
    throw new Error(`--cap must be an integer between 1 and ${B4_PROOF_MAX_CAP} (got ${cap}).`);
  }

  return {
    action: rawAction,
    cap,
    confirm,
    tableName,
    runId,
    endReason,
  };
}

export async function runProofControl(
  argv: string[],
  deps?: ProofControlDeps
): Promise<Record<string, unknown>> {
  const parsed = parseProofControlArgs(argv);
  if (parsed.action === 'begin' && parsed.runId !== undefined) {
    throw new Error(
      'Refusing proof:begin with manual --run-id. Each proof:begin invocation must generate a fresh run ID automatically (use --run-id only with proof:end).'
    );
  }
  if (parsed.action === 'end' && !parsed.confirm) {
    throw new Error('Refusing proof:end without explicit --confirm flag.');
  }

  let endpoint = 'injected';
  let budgetRepo = deps?.budgetRepo;
  let proofCampaignRepo = deps?.proofCampaignRepo;
  if (!budgetRepo || !proofCampaignRepo) {
    endpoint = resolveSafeLocalDynamoEndpoint(
      process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000'
    );
    const { docClient } = createDynamoClients({ endpoint });
    budgetRepo = budgetRepo ?? new DynamoBudgetRepo(docClient, parsed.tableName);
    proofCampaignRepo = proofCampaignRepo ?? new DynamoProofCampaignRepo(docClient, parsed.tableName);
  }
  const metadataPath =
    deps?.metadataPath !== undefined ? deps.metadataPath : resolveDefaultProofMetadataPath();

  if (parsed.action === 'begin') {
    const res = await beginProofCampaign(
      {
        cap: parsed.cap,
        confirm: parsed.confirm,
        tableName: parsed.tableName,
        budgetLimit: DEFAULT_BUDGET_LIMIT,
        reserveFloor: DEFAULT_RESERVE_FLOOR,
      },
      {
        budgetRepo,
        proofCampaignRepo,
        metadataPath,
        now: deps?.now,
      }
    );
    return {
      action: 'proof:begin',
      tableName: parsed.tableName,
      endpoint,
      status: res.status,
      runId: res.campaign.runId,
      cap: res.campaign.cap,
      cumulativeUsedAttempts: res.campaign.usedAttempts,
      byPath: res.campaign.byPath,
      cycleKey: res.campaign.cycleKey,
      baselineMonthlyUsed: res.campaign.baselineMonthlyUsed,
      usableMonthlyRemaining: res.budgetState.usableRemaining,
      effectiveB4Allowance: res.effectiveAllowance,
      startedAtUtc: res.campaign.startedAtUtc,
      metadataWritten: Boolean(res.metadataPath),
      windowsCmdEnv: res.windowsCmdEnv,
    };
  }

  const ended = await endProofCampaign(
    {
      confirm: parsed.confirm,
      runId: parsed.runId,
      endReason: parsed.endReason,
    },
    {
      proofCampaignRepo,
      metadataPath,
      now: deps?.now,
    }
  );
  return {
    action: 'proof:end',
    tableName: parsed.tableName,
    endpoint,
    status: ended.status,
    runId: ended.campaign?.runId ?? null,
    usedAttempts: ended.campaign?.usedAttempts ?? 0,
    cap: ended.campaign?.cap ?? null,
    byPath: ended.campaign?.byPath ?? {},
    startedAtUtc: ended.campaign?.startedAtUtc ?? null,
    endedAtUtc: ended.campaign?.endedAtUtc ?? null,
    metadataUpdated: Boolean(ended.metadataPath),
  };
}

async function main(): Promise<void> {
  const output = await runProofControl(process.argv.slice(2));
  console.log(JSON.stringify(output, null, 2));
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(entryArg).href) {
  main().catch((err) => {
    console.error('Proof control failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
