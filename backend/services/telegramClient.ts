import { redactTelegramSecrets, type TelegramConfig } from './telegramConfig';

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramReplyMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramUpdateMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean; username?: string };
  text?: string;
  date: number;
}

export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string };
  message?: {
    message_id: number;
    chat: { id: number; type: string };
  };
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramUpdateMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramBotProfile {
  id: number;
  is_bot: boolean;
  username?: string;
  first_name?: string;
}

export interface ITelegramClient {
  getMe(): Promise<TelegramBotProfile>;
  sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
    disableWebPagePreview?: boolean;
  }): Promise<{ message_id: number }>;
  getUpdates(params: {
    offset?: number;
    timeoutSeconds?: number;
    allowedUpdates?: string[];
  }): Promise<TelegramUpdate[]>;
  answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<boolean>;
  editMessageReplyMarkup(params: {
    chatId: string;
    messageId: number;
    replyMarkup?: TelegramReplyMarkup;
  }): Promise<boolean>;
}

export class TelegramApiError extends Error {
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly retryAfterSeconds?: number;
  public readonly isBlockedOrGone: boolean;
  public readonly isConflict: boolean;

  constructor(params: {
    message: string;
    statusCode: number;
    retryable: boolean;
    retryAfterSeconds?: number;
    isBlockedOrGone?: boolean;
    isConflict?: boolean;
  }) {
    super(redactTelegramSecrets(params.message));
    this.name = 'TelegramApiError';
    this.statusCode = params.statusCode;
    this.retryable = params.retryable;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.isBlockedOrGone = Boolean(params.isBlockedOrGone);
    this.isConflict = Boolean(params.isConflict) || params.statusCode === 409;
  }
}

interface TelegramEnvelope<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

/**
 * Pure fetch-backed Telegram Bot API client.
 * Redacts tokens, binding codes, and chat IDs from all thrown errors.
 */
export class HttpTelegramClient implements ITelegramClient {
  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(
    config: TelegramConfig,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
  ) {
    if (!config.enabled || !config.botToken) {
      throw new Error('Telegram client cannot be initialized when TELEGRAM_BOT_TOKEN is unset.');
    }
    this.botToken = config.botToken;
    this.apiBaseUrl = config.apiBaseUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultTimeoutMs = options.timeoutMs ?? 10_000;
  }

  private async call<T>(
    method: string,
    payload?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<T> {
    const url = `${this.apiBaseUrl}/bot${this.botToken}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: payload ? 'POST' : 'GET',
        headers: payload ? { 'content-type': 'application/json' } : undefined,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });

      let body: TelegramEnvelope<T>;
      try {
        body = (await response.json()) as TelegramEnvelope<T>;
      } catch {
        throw new TelegramApiError({
          message: `Telegram ${method} returned non-JSON HTTP ${response.status}`,
          statusCode: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }

      if (!response.ok || !body.ok || body.result === undefined) {
        const code = body.error_code ?? response.status;
        const retryAfter = body.parameters?.retry_after;
        const retryable = code === 429 || code >= 500;
        const isBlockedOrGone = code === 403;
        const isConflict = code === 409;
        const desc = body.description ?? `HTTP ${response.status}`;
        throw new TelegramApiError({
          message: `Telegram ${method} failed (${code}): ${desc}`,
          statusCode: code,
          retryable,
          retryAfterSeconds: typeof retryAfter === 'number' ? retryAfter : undefined,
          isBlockedOrGone,
          isConflict,
        });
      }

      return body.result;
    } catch (err) {
      if (err instanceof TelegramApiError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new TelegramApiError({
        message: `Telegram ${method} network/timeout error: ${msg}`,
        statusCode: 503,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async getMe(): Promise<TelegramBotProfile> {
    return this.call<TelegramBotProfile>('getMe');
  }

  async sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
    disableWebPagePreview?: boolean;
  }): Promise<{ message_id: number }> {
    return this.call<{ message_id: number }>('sendMessage', {
      chat_id: params.chatId,
      text: params.text,
      disable_web_page_preview: params.disableWebPagePreview ?? true,
      ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
    });
  }

  async getUpdates(params: {
    offset?: number;
    timeoutSeconds?: number;
    allowedUpdates?: string[];
  }): Promise<TelegramUpdate[]> {
    const pollSec = params.timeoutSeconds ?? 15;
    const httpTimeout = Math.max(this.defaultTimeoutMs, (pollSec + 5) * 1000);
    return this.call<TelegramUpdate[]>(
      'getUpdates',
      {
        offset: params.offset ?? 0,
        timeout: pollSec,
        allowed_updates: params.allowedUpdates ?? ['message', 'callback_query'],
      },
      httpTimeout
    );
  }

  async answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', {
      callback_query_id: params.callbackQueryId,
      ...(params.text ? { text: params.text } : {}),
      show_alert: params.showAlert ?? false,
    });
  }

  async editMessageReplyMarkup(params: {
    chatId: string;
    messageId: number;
    replyMarkup?: TelegramReplyMarkup;
  }): Promise<boolean> {
    try {
      const res = await this.call<boolean | Record<string, unknown>>('editMessageReplyMarkup', {
        chat_id: params.chatId,
        message_id: params.messageId,
        ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
      });
      return Boolean(res);
    } catch (err) {
      if (
        err instanceof TelegramApiError &&
        err.statusCode === 400 &&
        err.message.toLowerCase().includes('message is not modified')
      ) {
        return true;
      }
      throw err;
    }
  }
}
