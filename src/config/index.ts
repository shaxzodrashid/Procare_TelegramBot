import 'dotenv/config';

export type LogLevel = 'info' | 'debug' | 'extra-high';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: LogLevel;
  bot: {
    enabled: boolean;
    token?: string;
    username?: string;
    richMessagesEnabled: boolean;
    developerTelegramIds: string[];
    socialInbox?: {
      profileIds: string[];
      discussionGroupIds: string[];
      standaloneGroupIds: string[];
    };
  };
  api: {
    enabled: boolean;
    host: string;
    port: number;
    messageSendToken: string;
  };
  crm: {
    baseUrl: string;
    username: string;
    password: string;
    requestTimeoutMs: number;
    maxRetries: number;
  };
  mobile?: { baseUrl: string; username: string; password: string };
  database: {
    schema?: 'public' | 'telegram';
    host: string;
    port: number;
    user: string;
    password: string;
    name: string;
    ssl: boolean;
    poolMin: number;
    poolMax: number;
    acquireTimeoutMs: number;
  };
}

export class ConfigurationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid application configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigurationError';
  }
}

const readBoolean = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('must be "true" or "false"');
};

const readInteger = (
  value: string | undefined,
  fallback: number,
  options: { min: number; max: number },
): number => {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < options.min || parsed > options.max) {
    throw new Error(`must be an integer between ${options.min} and ${options.max}`);
  }
  return parsed;
};

const readEnum = <T extends string>(
  value: string | undefined,
  fallback: T,
  allowed: readonly T[],
): T => {
  if (value === undefined || value === '') return fallback;
  if (allowed.includes(value as T)) return value as T;
  throw new Error(`must be one of: ${allowed.join(', ')}`);
};

const readTelegramIdList = (value: string | undefined): string[] => {
  if (value === undefined || value.trim() === '') return [];
  const ids = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = ids.find((id) => !/^[1-9]\d{0,18}$/.test(id));
  if (invalid) throw new Error('must be a comma-separated list of Telegram numeric IDs');
  return [...new Set(ids)];
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): AppConfig => {
  const issues: string[] = [];
  const capture = <T>(name: string, reader: () => T, fallback: T): T => {
    try {
      return reader();
    } catch (error) {
      issues.push(`${name} ${error instanceof Error ? error.message : 'is invalid'}`);
      return fallback;
    }
  };

  const nodeEnv = capture(
    'NODE_ENV',
    () => readEnum(env.NODE_ENV, 'development', ['development', 'test', 'production'] as const),
    'development' as const,
  );
  const logLevel = capture(
    'LOG_LEVEL',
    () => readEnum(env.LOG_LEVEL, 'info', ['info', 'debug', 'extra-high'] as const),
    'info' as const,
  );
  const botEnabled = capture('BOT_ENABLED', () => readBoolean(env.BOT_ENABLED, true), true);
  const socialInboxEnabled = capture(
    'BOT_SOCIAL_INBOX_ENABLED',
    () => readBoolean(env.BOT_SOCIAL_INBOX_ENABLED, false),
    false,
  );
  const ids = (value?: string): string[] =>
    (value ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
  const profileIds = ids(env.BOT_SOCIAL_INBOX_PROFILE_IDS);
  const discussionGroupIds = ids(env.BOT_SOCIAL_INBOX_DISCUSSION_GROUP_IDS);
  const standaloneGroupIds = ids(env.BOT_SOCIAL_INBOX_STANDALONE_GROUP_IDS);
  if (socialInboxEnabled) {
    if (!botEnabled) issues.push('BOT_ENABLED must be true when BOT_SOCIAL_INBOX_ENABLED=true');
    if (!profileIds.length && !discussionGroupIds.length && !standaloneGroupIds.length) {
      issues.push('Configure a Telegram profile or group for the social inbox');
    }
    if (profileIds.some((id) => !/^[1-9]\d{0,15}$/.test(id))) {
      issues.push('BOT_SOCIAL_INBOX_PROFILE_IDS must contain Telegram user IDs');
    }
    if (discussionGroupIds.some((id) => !/^-[1-9]\d{0,15}$/.test(id))) {
      issues.push('BOT_SOCIAL_INBOX_DISCUSSION_GROUP_IDS must contain Telegram supergroup IDs');
    }
    if (
      standaloneGroupIds.some(
        (id) => !/^-[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)),
      )
    ) {
      issues.push('BOT_SOCIAL_INBOX_STANDALONE_GROUP_IDS must contain negative Telegram group IDs');
    }
    if (standaloneGroupIds.some((id) => discussionGroupIds.includes(id))) {
      issues.push('A Telegram group cannot be both standalone and linked');
    }
  }
  const richMessagesEnabled = capture(
    'RICH_MESSAGES_ENABLED',
    () => readBoolean(env.RICH_MESSAGES_ENABLED, false),
    false,
  );
  const developerTelegramIds = capture(
    'DEVELOPER_TELEGRAM_IDS',
    () => readTelegramIdList(env.DEVELOPER_TELEGRAM_IDS),
    [],
  );
  const apiEnabled = capture('API_ENABLED', () => readBoolean(env.API_ENABLED, true), true);
  const apiPort = capture(
    'API_PORT',
    () => readInteger(env.API_PORT, 3000, { min: 1, max: 65535 }),
    3000,
  );
  const requestTimeoutMs = capture(
    'CRM_REQUEST_TIMEOUT_MS',
    () => readInteger(env.CRM_REQUEST_TIMEOUT_MS, 10_000, { min: 100, max: 120_000 }),
    10_000,
  );
  const maxRetries = capture(
    'CRM_MAX_RETRIES',
    () => readInteger(env.CRM_MAX_RETRIES, 2, { min: 0, max: 5 }),
    2,
  );
  const databasePort = capture(
    'DB_PORT',
    () => readInteger(env.DB_PORT, 5432, { min: 1, max: 65535 }),
    5432,
  );
  const databaseSsl = capture('DB_SSL', () => readBoolean(env.DB_SSL, false), false);
  const databaseSchema = env.DB_SCHEMA?.trim() || 'public';
  if (databaseSchema !== 'public' && databaseSchema !== 'telegram') {
    issues.push('DB_SCHEMA must be public or telegram');
  }
  if (databaseSchema === 'telegram') {
    for (const key of ['DB_HOST', 'DB_USER', 'DB_NAME']) {
      if (!env[key]?.trim()) issues.push(`${key} is required when DB_SCHEMA=telegram`);
    }
  }
  const databasePoolMin = capture(
    'DB_POOL_MIN',
    () => readInteger(env.DB_POOL_MIN, 0, { min: 0, max: 100 }),
    0,
  );
  const databasePoolMax = capture(
    'DB_POOL_MAX',
    () => readInteger(env.DB_POOL_MAX, 10, { min: 1, max: 100 }),
    10,
  );
  const databaseAcquireTimeoutMs = capture(
    'DB_ACQUIRE_TIMEOUT_MS',
    () => readInteger(env.DB_ACQUIRE_TIMEOUT_MS, 10_000, { min: 100, max: 120_000 }),
    10_000,
  );

  if (botEnabled && !env.BOT_TOKEN?.trim())
    issues.push('BOT_TOKEN is required when BOT_ENABLED=true');
  if (!env.CRM_BASE_URL?.trim()) issues.push('CRM_BASE_URL is required');
  if (!env.TELEGRAM_BOT_BASIC_AUTH_USER?.trim()) {
    issues.push('TELEGRAM_BOT_BASIC_AUTH_USER is required');
  }
  if (!env.TELEGRAM_BOT_BASIC_AUTH_PASSWORD?.trim()) {
    issues.push('TELEGRAM_BOT_BASIC_AUTH_PASSWORD is required');
  }
  if (!env.DB_PASS) issues.push('DB_PASS is required');
  if (apiEnabled && !env.API_MESSAGE_SEND_TOKEN?.trim()) {
    issues.push('API_MESSAGE_SEND_TOKEN is required when API_ENABLED=true');
  }
  if (databasePoolMin > databasePoolMax) {
    issues.push('DB_POOL_MIN must be less than or equal to DB_POOL_MAX');
  }

  const mobileKeys = [
    'MOBILE_API_BASE_URL',
    'MOBILE_API_BASIC_AUTH_USER',
    'MOBILE_API_BASIC_AUTH_PASSWORD',
  ] as const;
  const mobileEnabled = mobileKeys.some((key) => Boolean(env[key]?.trim()));
  if (mobileEnabled) {
    for (const key of mobileKeys)
      if (!env[key]?.trim()) issues.push(`${key} is required when mobile auth is configured`);
    try {
      const url = new URL(env.MOBILE_API_BASE_URL ?? '');
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/'
      )
        throw new Error();
    } catch {
      issues.push(
        'MOBILE_API_BASE_URL must be an HTTP(S) origin without credentials, path, query or fragment',
      );
    }
    if (env.MOBILE_API_BASIC_AUTH_USER?.includes(':'))
      issues.push('MOBILE_API_BASIC_AUTH_USER must not contain a colon');
  }

  if (issues.length > 0) throw new ConfigurationError(issues);

  return {
    nodeEnv,
    logLevel,
    bot: {
      enabled: botEnabled,
      token: env.BOT_TOKEN?.trim(),
      username: env.BOT_USERNAME?.trim(),
      richMessagesEnabled,
      developerTelegramIds,
      ...(socialInboxEnabled
        ? { socialInbox: { profileIds, discussionGroupIds, standaloneGroupIds } }
        : {}),
    },
    api: {
      enabled: apiEnabled,
      host: env.API_HOST?.trim() || '0.0.0.0',
      port: apiPort,
      messageSendToken: env.API_MESSAGE_SEND_TOKEN?.trim() ?? '',
    },
    crm: {
      baseUrl: env.CRM_BASE_URL!.trim().replace(/\/+$/, ''),
      username: env.TELEGRAM_BOT_BASIC_AUTH_USER!.trim(),
      password: env.TELEGRAM_BOT_BASIC_AUTH_PASSWORD!,
      requestTimeoutMs,
      maxRetries,
    },
    mobile: mobileEnabled
      ? {
          baseUrl: env.MOBILE_API_BASE_URL!.trim().replace(/\/+$/, ''),
          username: env.MOBILE_API_BASIC_AUTH_USER!.trim(),
          password: env.MOBILE_API_BASIC_AUTH_PASSWORD!,
        }
      : undefined,
    database: {
      schema: databaseSchema === 'telegram' ? 'telegram' : 'public',
      host: env.DB_HOST?.trim() || 'localhost',
      port: databasePort,
      user: env.DB_USER?.trim() || 'postgres',
      password: env.DB_PASS!,
      name: env.DB_NAME?.trim() || 'probox_bot_db',
      ssl: databaseSsl,
      poolMin: databasePoolMin,
      poolMax: databasePoolMax,
      acquireTimeoutMs: databaseAcquireTimeoutMs,
    },
  };
};
