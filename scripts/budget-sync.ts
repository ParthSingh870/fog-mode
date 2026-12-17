import { DEFAULT_RESERVE_FLOOR } from '../shared/types';
import { createDynamoClients } from '../backend/repositories/dynamoClient';
import { DynamoBudgetRepo } from '../backend/repositories/dynamoRepo';
import { resolveBudgetCycleKey } from '../backend/repositories/timeUtils';

function parseArgs(argv: string[]): {
  used: number;
  limit: number;
  reserveFloor: number;
  tableName: string;
} {
  let used: number | undefined;
  let limit: number | undefined;
  let reserveFloor = DEFAULT_RESERVE_FLOOR;
  let tableName = process.env.DYNAMODB_TABLE_NAME ?? 'FogMode';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--used' && next !== undefined) {
      used = Number(next);
      i++;
    } else if (arg === '--limit' && next !== undefined) {
      limit = Number(next);
      i++;
    } else if (arg === '--reserve' && next !== undefined) {
      reserveFloor = Number(next);
      i++;
    } else if (arg === '--table' && next !== undefined) {
      tableName = next.trim();
      i++;
    }
  }

  if (used === undefined || !Number.isInteger(used) || used < 0) {
    throw new Error('Usage: npm run budget:sync -- --used <int>=0 --limit <int>0 [--reserve 150]');
  }
  if (limit === undefined || !Number.isInteger(limit) || limit <= 0) {
    throw new Error('Usage: npm run budget:sync -- --used <int>=0 --limit <int>0 [--reserve 150]');
  }
  if (!Number.isInteger(reserveFloor) || reserveFloor < DEFAULT_RESERVE_FLOOR) {
    throw new Error(`Reserve floor must be an integer >= ${DEFAULT_RESERVE_FLOOR}`);
  }
  return { used, limit, reserveFloor, tableName };
}

async function main(): Promise<void> {
  const { used, limit, reserveFloor, tableName } = parseArgs(process.argv.slice(2));
  const nowIso = new Date().toISOString();
  const resetDay = Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const cycleKey = resolveBudgetCycleKey(nowIso, resetDay);

  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const budgetRepo = new DynamoBudgetRepo(docClient, tableName);

  const result = await budgetRepo.syncFromProvider({
    cycleKey,
    used,
    limit,
    reserveFloor,
    syncedAtIso: nowIso,
  });

  console.log(
    JSON.stringify(
      {
        tableName,
        updated: result.updated,
        reason: result.reason,
        state: result.state,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Budget sync failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
