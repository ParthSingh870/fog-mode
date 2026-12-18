export interface TelegramConfig {
  enabled: boolean;
  botToken?: string;
  botUsername: string;
  apiBaseUrl: string;
}

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_BOT_USERNAME = 'FogModeAlertsBot';

/**
 * Redacts Telegram bot tokens, bearer tokens, binding codes in /start URLs,
 * and chat IDs before any error string is logged or persisted.
 */
export function redactTelegramSecrets(text: string): string {
  return text
    .replace(/bot\d{6,14}:[A-Za-z0-9_-]{20,}/gi, 'bot[REDACTED]')
    .replace(/\b\d{6,14}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TG_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(\?start=)[A-Za-z0-9_-]+/gi, '$1[REDACTED_CODE]')
    .replace(/(\/start\s+)[A-Za-z0-9_-]+/gi, '$1[REDACTED_CODE]')
    .replace(/("?chat_?id"?\s*[:=]\s*)"?-?\d{5,}"?/gi, '$1"[REDACTED_CHAT_ID]"');
}

function isPlaceholderToken(token: string): boolean {
  const lower = token.toLowerCase();
  return (
    !token ||
    lower.includes('replace_with') ||
    lower === 'placeholder' ||
    lower === 'changeme'
  );
}

/**
 * Validates Telegram Bot configuration safely from environment variables.
 * Never throws when credentials are absent in offline/demo mode (`enabled: false`).
 * Throws a clear, redacted error if credentials or base URL are malformed.
 */
export function loadTelegramConfig(
  env: Record<string, string | undefined> = process.env
): TelegramConfig {
  const rawToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const rawUser = (env.TELEGRAM_BOT_USERNAME ?? '').trim();
  const botUsername =
    rawUser && !rawUser.toLowerCase().includes('replace_with')
      ? rawUser.replace(/^@/, '')
      : DEFAULT_BOT_USERNAME;

  const rawBase = (env.TELEGRAM_API_BASE_URL ?? DEFAULT_TELEGRAM_API_BASE).trim();
  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    throw new Error(`Invalid TELEGRAM_API_BASE_URL configuration.`);
  }
  const isLocal = parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === 'localhost';
  if (parsedBase.protocol !== 'https:' && !(parsedBase.protocol === 'http:' && isLocal)) {
    throw new Error(
      'TELEGRAM_API_BASE_URL must use https: (or http://127.0.0.1 / localhost in local tests).'
    );
  }
  const apiBaseUrl = `${parsedBase.protocol}//${parsedBase.host}${parsedBase.pathname.replace(/\/+$/, '')}`;

  if (isPlaceholderToken(rawToken)) {
    return {
      enabled: false,
      botUsername,
      apiBaseUrl,
    };
  }

  if (!/^\d{6,14}:[A-Za-z0-9_-]{20,}$/.test(rawToken)) {
    throw new Error('TELEGRAM_BOT_TOKEN format is invalid (secret redacted).');
  }

  return {
    enabled: true,
    botToken: rawToken,
    botUsername,
    apiBaseUrl,
  };
}
