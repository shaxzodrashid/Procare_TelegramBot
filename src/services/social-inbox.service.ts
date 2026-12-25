import type { Knex } from 'knex';
import type { AppConfig } from '../config/index.js';
import type { UserRegistrationState } from '../types/registered-user.js';
import type { Logger } from '../utils/logger.js';
import type { RegisteredUserStore } from './registered-user.store.js';

type TelegramObject = Record<string, unknown>;
type QueueRow = {
  id: string;
  update: TelegramObject;
  registered_customer_id: string | null;
  attempts: number;
  failed: boolean;
  available_at: Date;
};

const object = (value: unknown): TelegramObject | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as TelegramObject) : null;

const numericId = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;

function hasContent(item: TelegramObject): boolean {
  if (item.text || item.caption) return true;
  if (Array.isArray(item.photo) && item.photo.some((size) => object(size)?.file_id)) return true;
  return ['voice', 'audio', 'video', 'video_note', 'animation', 'document', 'sticker'].some(
    (field) => Boolean(object(item[field])?.file_id),
  );
}

function ownContact(item: TelegramObject): TelegramObject | null {
  const contact = object(item.contact);
  const sender = object(item.from);
  const chat = object(item.chat);
  const id = numericId(sender?.id);
  if (
    !id ||
    sender?.is_bot ||
    item.sender_business_bot ||
    item.forward_origin ||
    item.sender_chat ||
    chat?.type !== 'private' ||
    numericId(chat.id) !== id ||
    numericId(contact?.user_id) !== id ||
    typeof contact?.phone_number !== 'string'
  )
    return null;
  return { user_id: contact.user_id, phone_number: contact.phone_number };
}

export function readDiscussionUpdate(
  update: TelegramObject,
  standalone = false,
): TelegramObject | null {
  const item = object(update.message ?? update.edited_message);
  const type = object(item?.chat)?.type;
  if (!item || (type !== 'supergroup' && !(standalone && type === 'group'))) return null;
  if (item.contact || item.business_connection_id || item.sender_business_bot) return null;
  if (item.is_automatic_forward) return standalone ? null : item;
  if (!hasContent(item)) return null;
  // Preserve replies sent as a channel or anonymous admin for CRM echo matching.
  if (item.sender_chat) return item.reply_to_message ? item : null;
  const sender = object(item.from);
  if (sender?.is_bot || !numericId(sender?.id)) return null;
  return item;
}

function customerId(state: UserRegistrationState | null): string | null {
  if (state?.employee?.is_active || !state?.client?.is_active) return null;
  return state.client.crm_client_id;
}

export class TelegramSocialInbox {
  private readonly connections = new Map<string, boolean>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private work: Promise<void> | null = null;
  private readonly profile_ids: Set<string>;
  private readonly discussion_ids: Set<string>;
  private readonly standalone_ids: Set<string>;

  constructor(
    private readonly db: Knex,
    private readonly crm: AppConfig['crm'],
    inbox: NonNullable<AppConfig['bot']['socialInbox']>,
    private readonly registered: Pick<RegisteredUserStore, 'findByTelegramId'>,
    private readonly logger: Pick<Logger, 'warn'>,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.profile_ids = new Set(inbox.profileIds);
    this.discussion_ids = new Set(inbox.discussionGroupIds);
    this.standalone_ids = new Set(inbox.standaloneGroupIds);
  }

  async capture(updates: unknown[], lookup: (id: string) => Promise<unknown>): Promise<void> {
    for (const value of updates) {
      const update = object(value);
      const update_id = numericId(update?.update_id);
      if (!update || !update_id) continue;
      const connection = object(update.business_connection);
      if (connection && typeof connection.id === 'string') {
        const owner_id = numericId(object(connection.user)?.id);
        const belongs = owner_id !== null && this.profile_ids.has(owner_id);
        if (belongs) await this.save(`${update_id}:connection`, update, null);
        this.connections.set(connection.id, belongs && connection.is_enabled === true);
        continue;
      }

      const private_update = object(
        update.business_message ??
          update.edited_business_message ??
          update.deleted_business_messages,
      );
      if (private_update && typeof private_update.business_connection_id === 'string') {
        const contact = ownContact(private_update);
        if (private_update.contact && !contact) continue;
        if (!hasContent(private_update) && !contact && !update.deleted_business_messages) continue;
        const connection_id = private_update.business_connection_id;
        if (!this.connections.has(connection_id) && this.profile_ids.size) {
          const confirmed = object(await lookup(connection_id));
          const owner_id = numericId(object(confirmed?.user)?.id);
          const belongs = owner_id !== null && this.profile_ids.has(owner_id);
          if (belongs) {
            await this.save(
              `${update_id}:connection`,
              {
                update_id: update.update_id,
                business_connection: confirmed,
              },
              null,
            );
          }
          this.connections.set(connection_id, belongs && confirmed?.is_enabled === true);
        }
        if (this.connections.get(connection_id)) {
          await this.save(
            `${update_id}:message`,
            contact
              ? {
                  ...update,
                  [update.business_message ? 'business_message' : 'edited_business_message']: {
                    ...private_update,
                    contact,
                  },
                }
              : update,
            customerId(await this.registration(private_update)),
          );
        }
        continue;
      }

      const item = object(update.message ?? update.edited_message);
      const chat_id = numericId(object(item?.chat)?.id);
      if (!chat_id) continue;
      const standalone = this.standalone_ids.has(chat_id);
      if (!standalone && !this.discussion_ids.has(chat_id)) continue;
      const discussion = readDiscussionUpdate(update, standalone);
      if (!discussion) continue;
      const state = await this.registration(discussion);
      if (state?.employee?.is_active && !discussion.reply_to_message) continue;
      await this.save(`${update_id}:message`, update, customerId(state));
    }
  }

  start(): void {
    this.timer = setInterval(() => {
      if (this.work) return;
      this.work = this.drain()
        .catch(() => {
          this.logger.warn('Telegram social inbox delivery will retry');
        })
        .finally(() => {
          this.work = null;
        });
    }, 1000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.work;
  }

  private async registration(message: TelegramObject): Promise<UserRegistrationState | null> {
    if (message.sender_chat || message.sender_business_bot || message.is_automatic_forward)
      return null;
    const sender = object(message.from);
    const sender_id = numericId(sender?.id);
    if (!sender_id || sender?.is_bot === true) return null;
    return this.registered.findByTelegramId(sender_id);
  }

  private async save(
    capture_key: string,
    update: TelegramObject,
    registered_customer_id: string | null,
  ) {
    await this.db('social_inbox_update_queue')
      .insert({ capture_key, update, registered_customer_id })
      .onConflict('capture_key')
      .ignore();
  }

  private async drain(): Promise<void> {
    for (let index = 0; index < 20; index++) {
      if (!(await this.deliverNext())) break;
    }
  }

  async deliverNext(): Promise<boolean> {
    const row = await this.db<QueueRow>('social_inbox_update_queue')
      .where({ failed: false })
      .orderBy('id')
      .first();
    if (!row || row.available_at > new Date()) return false;
    const credentials = Buffer.from(`${this.crm.username}:${this.crm.password}`).toString('base64');
    let status: number | null = null;
    try {
      const response = await this.fetcher(
        `${this.crm.baseUrl}/api/v1/social-inbox/telegram/updates`,
        {
          method: 'POST',
          headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/json' },
          redirect: 'error',
          body: JSON.stringify({
            update: row.update,
            ...(row.registered_customer_id
              ? { registered_customer_id: row.registered_customer_id }
              : {}),
          }),
          signal: AbortSignal.timeout(this.crm.requestTimeoutMs),
        },
      );
      status = response.status;
      const result: unknown = response.ok ? await response.json() : null;
      if (response.status === 202 && object(result)?.accepted === true) {
        await this.db('social_inbox_update_queue').where({ id: row.id }).delete();
        return true;
      }
    } catch {
      // The CRM deduplicates the update if it committed before the response was lost.
    }
    const attempts = row.attempts + 1;
    const terminal = status === 400 || status === 422;
    await this.db('social_inbox_update_queue')
      .where({ id: row.id })
      .update({
        attempts,
        failed: terminal,
        last_status: status,
        available_at: new Date(Date.now() + Math.min(300, 2 ** attempts) * 1000),
      });
    if (attempts === 1 || terminal)
      this.logger.warn(
        `Telegram social inbox update needs attention (status ${status ?? 'unavailable'})`,
      );
    return terminal;
  }
}
