import { ensureFogModeTable, DEFAULT_TABLE_NAME } from '../backend/repositories/bootstrap';
import { createDynamoClients } from '../backend/repositories/dynamoClient';

async function main(): Promise<void> {
  const endpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
  const tableName = process.env.DYNAMODB_TABLE_NAME ?? DEFAULT_TABLE_NAME;
  const { baseClient } = createDynamoClients({ endpoint });

  const result = await ensureFogModeTable(baseClient, tableName);
  console.log(JSON.stringify({ endpoint, ...result }));
}

main().catch((err) => {
  console.error('DynamoDB bootstrap failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
