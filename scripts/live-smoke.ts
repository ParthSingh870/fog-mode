import { createDynamoClients } from '../backend/repositories/dynamoClient';
import {
  DynamoBudgetRepo,
  DynamoProofCampaignRepo,
} from '../backend/repositories/dynamoRepo';
import { parseLiveSmokeArgs, runLiveSmoke } from '../backend/services/liveSmoke';
import {
  isProofModeExplicitlyRequested,
  resolveDefaultProofMetadataPath,
} from '../backend/services/proofCampaign';

async function main(): Promise<void> {
  const options = parseLiveSmokeArgs(process.argv.slice(2));
  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const budgetRepo = new DynamoBudgetRepo(docClient, tableName);
  const proofCampaignRepo = new DynamoProofCampaignRepo(docClient, tableName);

  const summary = await runLiveSmoke(options, {
    budgetRepo,
    proofCampaignRepo,
    proofMetadataPath: resolveDefaultProofMetadataPath(),
    requireProofMetadataFile: isProofModeExplicitlyRequested(),
    apiKey: process.env.RAILRADAR_API_KEY,
    baseUrl: process.env.RAILRADAR_BASE_URL,
  });

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('Live smoke aborted:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
