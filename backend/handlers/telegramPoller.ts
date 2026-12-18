import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { HttpTelegramClient, type ITelegramClient } from '../services/telegramClient';
import { loadTelegramConfig, redactTelegramSecrets } from '../services/telegramConfig';
import { pollTelegramOnce, type TelegramPollSummary } from '../services/telegramPollerService';
import type { RepoBundle } from '../repositories/inMemoryRepo';

export interface TelegramPollerDeps {
  repos: RepoBundle;
  telegram: ITelegramClient;
  nowIso?: () => string;
  timeoutSeconds?: number;
}

export function createTelegramPollerHandler(deps: TelegramPollerDeps) {
  return async function handleTelegramPoll(): Promise<TelegramPollSummary> {
    return pollTelegramOnce({
      repos: deps.repos,
      telegram: deps.telegram,
      nowIso: deps.nowIso,
      timeoutSeconds: deps.timeoutSeconds ?? 5,
    });
  };
}

export async function telegramPollerHandler(): Promise<
  TelegramPollSummary | { skipped: true; reason: string }
> {
  const cfg = loadTelegramConfig();
  if (!cfg.enabled) {
    return { skipped: true, reason: 'TELEGRAM_DISABLED' };
  }
  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim() || 'FogMode';
  const { docClient } = createDynamoClients();
  const repos = createDynamoRepos(docClient, tableName);
  const telegram = new HttpTelegramClient(cfg);
  try {
    return await pollTelegramOnce({ repos, telegram, timeoutSeconds: 5 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactTelegramSecrets(msg));
  }
}
