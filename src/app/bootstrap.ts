import type { Bot } from 'grammy';
import type { FastifyInstance } from 'fastify';

import { createApiServer } from '../api/server.js';
import {
  clearLocalizedBotCommands,
  createBot,
  setLocalizedBotCommands,
} from '../bot/create-bot.js';
import type { BotContext } from '../bot/context.js';
import type { AppConfig } from '../config/index.js';
import { createDatabase, migrateDatabase, verifySharedDatabase } from '../database/database.js';
import { PostgresActionExportService } from '../services/action-export.service.js';
import { PostgresApiErrorLocalizationStore } from '../services/api-error-localization.service.js';
import { BotDirectMessageService } from '../services/bot-notification.service.js';
import {
  EmployeeNotificationService,
  PostgresEmployeeNotificationStore,
} from '../services/employee-notification.service.js';
import { HttpClientRepairOrderService } from '../services/client-repair-order.service.js';
import { HttpClientRegistrationService } from '../services/client-registration.service.js';
import { HttpOtpAuthService } from '../services/otp-auth.service.js';
import { SystemHealthMonitor } from '../services/health.service.js';
import { PostgresMessageTemplateStore } from '../services/message-template.service.js';
import { PostgresRegisteredUserStore } from '../services/registered-user.store.js';
import {
  HttpRepairOrderStatusService,
  PostgresRepairOrderStatusNameStore,
} from '../services/repair-order-status.service.js';
import { HttpRepairOrderService } from '../services/repair-order.service.js';
import { PostgresSupportMessageStore } from '../services/support-message.store.js';
import { TelegramSocialInbox } from '../services/social-inbox.service.js';
import { PostgresUnknownClientStore } from '../services/unknown-client.store.js';
import type { Logger } from '../utils/logger.js';

export interface RunningApplication {
  stop(signal?: string): Promise<void>;
}

export const bootstrap = async (config: AppConfig, logger: Logger): Promise<RunningApplication> => {
  let bot: Bot<BotContext> | undefined;
  let botTask: Promise<void> | undefined;
  let api: FastifyInstance | undefined;
  let directMessageService: BotDirectMessageService | undefined;
  let employeeNotificationService: EmployeeNotificationService | undefined;
  let stopping = false;

  const sharedDatabase = config.database.schema === 'telegram';
  const database = createDatabase(config.database);
  const healthMonitor = new SystemHealthMonitor({
    database,
    botEnabled: config.bot.enabled,
    apiEnabled: config.api.enabled,
  });
  try {
    if (sharedDatabase) {
      await verifySharedDatabase(database);
    } else {
      await migrateDatabase(database);
    }
  } catch (error) {
    await database.destroy();
    throw error;
  }
  healthMonitor.markMigrationsCompleted();
  logger.info(
    sharedDatabase ? 'CRM PostgreSQL storage verified' : 'PostgreSQL migrations completed',
  );

  const registrationService = new HttpClientRegistrationService(
    {
      baseUrl: config.crm.baseUrl,
      username: config.crm.username,
      password: config.crm.password,
      timeoutMs: config.crm.requestTimeoutMs,
      maxRetries: config.crm.maxRetries,
    },
    logger,
  );
  const repairOrderService = new HttpRepairOrderService(
    {
      baseUrl: config.crm.baseUrl,
      username: config.crm.username,
      password: config.crm.password,
      timeoutMs: config.crm.requestTimeoutMs,
      maxRetries: config.crm.maxRetries,
    },
    logger,
  );
  const clientRepairOrderService = new HttpClientRepairOrderService(
    {
      baseUrl: config.crm.baseUrl,
      username: config.crm.username,
      password: config.crm.password,
      timeoutMs: config.crm.requestTimeoutMs,
      maxRetries: config.crm.maxRetries,
    },
    logger,
  );
  const repairOrderStatusService = new HttpRepairOrderStatusService(
    {
      baseUrl: config.crm.baseUrl,
      username: config.crm.username,
      password: config.crm.password,
      timeoutMs: config.crm.requestTimeoutMs,
      maxRetries: config.crm.maxRetries,
    },
    logger,
  );
  const otpAuthService = config.mobile
    ? new HttpOtpAuthService(
        {
          baseUrl: config.mobile.baseUrl,
          username: config.mobile.username,
          password: config.mobile.password,
          timeoutMs: config.crm.requestTimeoutMs,
          maxRetries: config.crm.maxRetries,
        },
        logger,
      )
    : undefined;
  const unknownClientStore = new PostgresUnknownClientStore(database);
  const registeredUserStore = new PostgresRegisteredUserStore(database, sharedDatabase);
  const socialInbox = config.bot.socialInbox
    ? new TelegramSocialInbox(
        database,
        config.crm,
        config.bot.socialInbox.profileIds,
        config.bot.socialInbox.discussionGroupIds,
        registeredUserStore,
        logger,
      )
    : undefined;
  const messageTemplateStore = new PostgresMessageTemplateStore(database);
  const employeeNotificationStore = new PostgresEmployeeNotificationStore(database);
  const repairOrderStatusNameStore = new PostgresRepairOrderStatusNameStore(database);
  const apiErrorLocalizationStore = new PostgresApiErrorLocalizationStore(database);
  const supportMessageStore = new PostgresSupportMessageStore(database);
  const actionExportService = new PostgresActionExportService(database);

  if (config.bot.enabled) {
    bot = createBot(config.bot.token!, {
      registrationService,
      repairOrderService,
      clientRepairOrderService,
      repairOrderStatusService,
      otpAuthService,
      unknownClientStore,
      registeredUserStore,
      liveRegistration: sharedDatabase,
      messageTemplateStore,
      employeeNotificationStore,
      repairOrderStatusNameStore,
      apiErrorLocalizationStore,
      supportMessageStore,
      actionExportService,
      logger,
      allowManualPhoneEntry: config.nodeEnv === 'development',
      richMessagesEnabled: config.bot.richMessagesEnabled,
      developerTelegramIds: new Set(config.bot.developerTelegramIds),
      socialInboxActive: Boolean(socialInbox),
    });
    if (socialInbox) {
      const socialBot = bot;
      socialBot.api.config.use(async (previous, method, payload, signal) => {
        const result = await previous(method, payload, signal);
        if (method === 'getUpdates' && result.ok && Array.isArray(result.result)) {
          await socialInbox.capture(result.result, (id) => socialBot.api.getBusinessConnection(id));
        }
        return result;
      });
    }
    await bot.init();
    healthMonitor.markBotAuthenticated(bot.botInfo.username);
    healthMonitor.setTelegramProbe(async () => {
      const me = await bot!.api.getMe();
      return { id: me.id, username: me.username };
    });
    await setLocalizedBotCommands(bot);
    directMessageService = new BotDirectMessageService(
      registeredUserStore,
      messageTemplateStore,
      bot.api,
      supportMessageStore,
      { logger },
    );
    logger.info(`Telegram bot @${bot.botInfo.username} authenticated`);
    employeeNotificationService = new EmployeeNotificationService(
      employeeNotificationStore,
      registeredUserStore,
      directMessageService,
      logger,
    );
  }

  if (config.api.enabled) {
    api = createApiServer(config, logger, {
      directMessageSender: directMessageService,
      employeeNotificationStore,
      employeeNotificationService,
      directFileSender: directMessageService,
      otpSender: directMessageService,
      healthReporter: healthMonitor,
    });
    await api.listen({ host: config.api.host, port: config.api.port });
    healthMonitor.markApiListening();
    logger.info(`Health API listening on ${config.api.host}:${config.api.port}`);
  }

  if (bot) {
    healthMonitor.markBotPollingStarting();
    socialInbox?.start();
    botTask = bot
      .start({
        ...(socialInbox
          ? {
              allowed_updates: [
                'message',
                'edited_message',
                'callback_query',
                'my_chat_member',
                'business_connection',
                'business_message',
                'edited_business_message',
                'deleted_business_messages',
              ],
            }
          : {}),
        onStart: (botInfo) => {
          healthMonitor.markBotPollingRunning(botInfo.username);
          logger.info(`Telegram bot @${botInfo.username} started`);
        },
      })
      .catch((error: unknown) => {
        if (!stopping) {
          healthMonitor.markBotPollingFailed(error);
          logger.error('Telegram bot polling stopped unexpectedly', error);
        }
      });
  }

  return {
    async stop(signal = 'shutdown'): Promise<void> {
      if (stopping) return;
      stopping = true;
      logger.info(`Stopping application after ${signal}`);

      if (bot) {
        healthMonitor.markBotPollingStopping();
        try {
          await clearLocalizedBotCommands(bot);
        } catch (error) {
          logger.warn('Failed to clear Telegram command menu before shutdown', error);
        }
        await bot.stop();
        healthMonitor.markBotPollingStopped();
      }
      if (botTask) await botTask;
      await socialInbox?.stop();
      if (api) await api.close();
      await database.destroy();

      logger.info('Application stopped');
    },
  };
};
