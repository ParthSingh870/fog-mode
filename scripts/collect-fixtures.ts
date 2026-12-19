import { createDynamoClients } from '../backend/repositories/dynamoClient';
import {
  DynamoBudgetRepo,
  DynamoProofCampaignRepo,
} from '../backend/repositories/dynamoRepo';
import {
  parseCollectorArgs,
  runFixtureCollection,
} from '../backend/services/fixtureCollector';
import { resolveDefaultProofMetadataPath } from '../backend/services/proofCampaign';

async function main(): Promise<void> {
  const options = parseCollectorArgs(process.argv.slice(2));
  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const budgetRepo = new DynamoBudgetRepo(docClient, tableName);
  const proofCampaignRepo = new DynamoProofCampaignRepo(docClient, tableName);

  const summary = await runFixtureCollection(options, {
    budgetRepo,
    proofCampaignRepo,
    proofMetadataPath: resolveDefaultProofMetadataPath(),
    apiKey: process.env.RAILRADAR_API_KEY,
    baseUrl: process.env.RAILRADAR_BASE_URL,
  });

  console.log(JSON.stringify(summary, null, 2));
  if (summary.stoppedReason === 'PROOF_CAMPAIGN_ACTIVE') {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    'Fixture collector aborted:',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
});
