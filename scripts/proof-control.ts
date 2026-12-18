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

export interface ParsedProofControlArgs {
  action: 'begin' | 'end';
  cap: number;
  confirm: boolean;
  tableName: string;
  runId?: string;
  endReason?: string;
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
    } else if (arg === '--run-id' && next !== undefined) {
      runId = next.trim();
      i++;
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

async function main(): Promise<void> {
  const parsed = parseProofControlArgs(process.argv.slice(2));
  const endpoint = resolveSafeLocalDynamoEndpoint(
    process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000'
  );
  const { docClient } = createDynamoClients({ endpoint });
  const budgetRepo = new DynamoBudgetRepo(docClient, parsed.tableName);
  const proofCampaignRepo = new DynamoProofCampaignRepo(docClient, parsed.tableName);
  const metadataPath = resolveDefaultProofMetadataPath();

  if (parsed.action === 'begin') {
    const res = await beginProofCampaign(
      {
        cap: parsed.cap,
        confirm: parsed.confirm,
        tableName: parsed.tableName,
        budgetLimit: DEFAULT_BUDGET_LIMIT,
        reserveFloor: DEFAULT_RESERVE_FLOOR,
        runId: parsed.runId,
      },
      {
        budgetRepo,
        proofCampaignRepo,
        metadataPath,
      }
    );
    console.log(
      JSON.stringify(
        {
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
        },
        null,
        2
      )
    );
    return;
  }

  if (!parsed.confirm) {
    throw new Error('Refusing proof:end without explicit --confirm flag.');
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
    }
  );
  console.log(
    JSON.stringify(
      {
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
      },
      null,
      2
    )
  );
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(entryArg).href) {
  main().catch((err) => {
    console.error('Proof control failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
