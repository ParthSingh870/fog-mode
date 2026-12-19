import { createDynamoClients } from '../backend/repositories/dynamoClient';
import {
  DynamoAlternativesCacheRepo,
  DynamoBudgetRepo,
} from '../backend/repositories/dynamoRepo';
import {
  parseAlternativesSmokeArgs,
  runAlternativesSmoke,
} from '../backend/services/alternativesSmoke';

async function main(): Promise<void> {
  const options = parseAlternativesSmokeArgs(process.argv.slice(2));
  const tableName =
    options.tableName ?? ((process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode');
  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const budgetRepo = new DynamoBudgetRepo(docClient, tableName);
  const alternativesCacheRepo = new DynamoAlternativesCacheRepo(docClient, tableName);

  const summary = await runAlternativesSmoke(options, {
    budgetRepo,
    alternativesCacheRepo,
    apiKey: process.env.RAILRADAR_API_KEY,
    baseUrl: process.env.RAILRADAR_BASE_URL,
  });

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(
    'Alternatives smoke aborted:',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
});
