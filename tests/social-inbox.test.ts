import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import { TelegramSocialInbox, readDiscussionUpdate } from '../src/services/social-inbox.service.js';

interface QueueRow {
  id: string;
  capture_key: string;
  update: Record<string, unknown>;
  registered_customer_id?: string | null;
  attempts: number;
  failed: boolean;
  available_at: Date;
}

function fixture(fetcher: typeof fetch) {
  const rows: QueueRow[] = [];
  const db = () => ({
    insert: (item: Pick<QueueRow, 'capture_key' | 'update' | 'registered_customer_id'>) => ({
      onConflict: () => ({
        ignore: async () => {
          if (rows.some((row) => row.capture_key === item.capture_key)) return;
          rows.push({
            ...item,
            id: String(rows.length + 1),
            attempts: 0,
            failed: false,
            available_at: new Date(0),
          });
        },
      }),
    }),
    where: (scope: { id?: string }) => ({
      orderBy: () => ({ first: async () => rows.find((row) => !row.failed) }),
      delete: async () => {
        const index = rows.findIndex((row) => row.id === scope.id);
        if (index >= 0) rows.splice(index, 1);
      },
      update: async (values: Partial<QueueRow>) => {
        const row = rows.find((record) => record.id === scope.id);
        if (row) Object.assign(row, values);
      },
    }),
  });
  const service = new TelegramSocialInbox(
    db as unknown as Knex,
    {
      baseUrl: 'https://crm.example',
      username: 'fixture',
      password: 'fixture-secret',
      requestTimeoutMs: 1500,
      maxRetries: 1,
    },
    ['900'],
    ['-100111'],
    {
      findByTelegramId: async (id) => ({
        user: {
          telegram_id: id,
          telegram_username: null,
          first_name: 'Fixture',
          last_name: null,
          phone_number: '',
          locale: 'uz',
          should_restart: false,
        },
        client: {
          crm_client_id: 'fixture-customer',
          customer_code: null,
          status: 'Open',
          is_active: true,
        },
      }),
    },
    { warn: () => undefined },
    fetcher,
  );
  return { rows, service };
}

const message = {
  update_id: 10,
  business_message: {
    business_connection_id: 'fixture-id',
    from: { id: 401 },
    text: 'Can you help?',
  },
};

describe('Telegram CRM social inbox intake', () => {
  it('captures the authorized business connection before the message and deduplicates Telegram replays', async () => {
    const { rows, service } = fixture(async () => new Response(null, { status: 503 }));
    let lookups = 0;
    const lookup = async () => {
      lookups += 1;
      return { id: 'fixture-id', user: { id: 900 }, is_enabled: true };
    };
    await service.capture([message, message], lookup);
    assert.equal(lookups, 1);
    assert.deepEqual(
      rows.map((row) => row.capture_key),
      ['10:connection', '10:message'],
    );
    assert.equal(rows[1]?.registered_customer_id, 'fixture-customer');
  });

  it('keeps regular bot DMs and unauthorized profiles or groups out of the capture queue', async () => {
    const { rows, service } = fixture(async () => new Response(null, { status: 503 }));
    const discussion = {
      update_id: 12,
      message: {
        chat: { type: 'supergroup', id: -100111 },
        reply_to_message: { message_id: 1 },
        text: 'Hello',
      },
    };
    const other = {
      update_id: 13,
      message: { ...discussion.message, chat: { type: 'supergroup', id: -100222 } },
    };
    const ordinary = {
      update_id: 14,
      message: { chat: { type: 'private', id: 1 }, text: 'Hello' },
    };
    await service.capture([message, discussion, other, ordinary], async () => ({
      id: 'fixture-id',
      user: { id: 901 },
      is_enabled: true,
    }));
    assert.equal(readDiscussionUpdate(ordinary), null);
    assert.deepEqual(
      rows.map((row) => row.capture_key),
      ['12:message'],
    );
  });

  it('retains a failed CRM write and deletes the queue row only after a valid acceptance', async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const { rows, service } = fixture(async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as unknown });
      if (requests.length === 1) return new Response(null, { status: 503 });
      return Response.json({ accepted: true }, { status: 202 });
    });
    const discussion = {
      update_id: 12,
      message: {
        chat: { type: 'supergroup', id: -100111 },
        from: { id: 4 },
        message_thread_id: 2,
        text: 'Public',
      },
    };
    await service.capture([discussion], async () => null);
    assert.equal(await service.deliverNext(), false);
    const pending = rows[0];
    assert.ok(pending);
    assert.equal(pending.attempts, 1);
    pending.available_at = new Date(0);
    assert.equal(await service.deliverNext(), true);
    assert.deepEqual(rows, []);
    assert.deepEqual(requests[1], {
      url: 'https://crm.example/api/v1/social-inbox/telegram/updates',
      body: { update: discussion, registered_customer_id: 'fixture-customer' },
    });
  });
});
