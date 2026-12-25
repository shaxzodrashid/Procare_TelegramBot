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
    {
      profileIds: ['900'],
      discussionGroupIds: ['-100111'],
      standaloneGroupIds: ['-222', '-100333'],
    },
    {
      findByTelegramId: async (id) =>
        id === '999'
          ? null
          : {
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
              employee:
                id === '800'
                  ? {
                      crm_admin_id: 'fixture-admin',
                      status: 'Open',
                      is_active: true,
                      created_at: '',
                      updated_at: '',
                    }
                  : undefined,
            },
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
        from: { id: 401 },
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

  it('relays unthreaded questions, edits, media and channel posts once with the original group and sender', async () => {
    const requests: unknown[] = [];
    const { rows, service } = fixture(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as unknown);
      return Response.json({ accepted: true }, { status: 202 });
    });
    const chat = { type: 'supergroup', id: -100111 };
    const from = { id: 999, is_bot: false };
    const updates = [
      ...['Alo', 'Salom', 'Arginal batareya qancha'].map((text, index) => ({
        update_id: 100 + index,
        message: { chat, from, message_id: 10 + index, text },
      })),
      { update_id: 103, edited_message: { chat, from, message_id: 12, text: 'Batareya qancha?' } },
      {
        update_id: 104,
        message: { chat, message_id: 13, is_automatic_forward: true, sender_chat: { id: -100444 } },
      },
      {
        update_id: 105,
        message: {
          chat,
          message_id: 14,
          sender_chat: chat,
          reply_to_message: { message_id: 12 },
          text: 'Staff reply',
        },
      },
      {
        update_id: 106,
        message: {
          chat: { type: 'group', id: -222 },
          from,
          message_id: 1,
          photo: [{ file_id: 'image' }],
        },
      },
      {
        update_id: 107,
        message: {
          chat: { type: 'supergroup', id: -100333 },
          from,
          message_id: 2,
          is_topic_message: true,
          message_thread_id: 1,
          text: 'Question',
        },
      },
    ];
    const known = {
      update_id: 108,
      message: { chat, from: { id: 401 }, message_id: 15, text: 'Hi' },
    };
    await service.capture([...updates, ...updates, known], async () => null);
    assert.equal(rows.length, updates.length + 1);
    for (let i = 0; i <= updates.length; i++) assert.equal(await service.deliverNext(), true);
    assert.deepEqual(requests, [
      ...updates.map((update) => ({ update })),
      { update: known, registered_customer_id: 'fixture-customer' },
    ]);
  });

  it('skips unauthorized groups, service updates, contacts, bots and staff chatter', async () => {
    const { rows, service } = fixture(async () => new Response(null, { status: 503 }));
    const chat = { type: 'supergroup', id: -100111 };
    const base = { chat, from: { id: 401 }, message_id: 1, text: 'Hello' };
    const ignored = [
      { chat: { ...chat, id: -100222 } },
      { chat: { ...chat, type: 'private' } },
      { text: undefined, new_chat_members: [{ id: 42 }] },
      { contact: { user_id: 401 } },
      { from: { id: 800 } },
      { from: { id: 401, is_bot: true } },
      { sender_chat: chat },
      { sender_business_bot: { id: 1 } },
      { business_connection_id: 'unrelated' },
      { chat: { type: 'supergroup', id: -100333 }, is_automatic_forward: true },
    ];
    await service.capture(
      ignored.map((item, update_id) => ({ update_id, message: { ...base, ...item } })),
      async () => null,
    );
    assert.deepEqual(rows, []);
  });

  it('preserves captionless Business and discussion media through the CRM relay exactly once', async () => {
    const forwarded: unknown[] = [];
    const { rows, service } = fixture(async (_url, init) => {
      forwarded.push(JSON.parse(String(init?.body)) as unknown);
      return Response.json({ accepted: true }, { status: 202 });
    });
    const media = [
      { photo: [{ file_id: 'photo' }] },
      { voice: { file_id: 'voice', mime_type: 'audio/ogg' } },
      { audio: { file_id: 'audio' } },
      { video_note: { file_id: 'round', length: 240 } },
      { video: { file_id: 'movie' } },
      { document: { file_id: 'doc', file_name: 'audio.ogg' } },
      { animation: { file_id: 'animation' } },
      { sticker: { file_id: 'sticker' } },
    ];
    const updates = media.flatMap((content, i) => [
      {
        update_id: 100 + i,
        business_message: {
          business_connection_id: 'fixture-id',
          from: { id: 401 },
          chat: { id: 401, type: 'private' },
          message_id: 1 + i,
          ...content,
        },
      },
      {
        update_id: 200 + i,
        message: {
          chat: { id: -100111, type: 'supergroup' },
          from: { id: 401 },
          message_thread_id: 1,
          message_id: 10 + i,
          ...content,
        },
      },
    ]);
    const lookup = async () => ({ id: 'fixture-id', user: { id: 900 }, is_enabled: true });
    await service.capture([...updates, ...updates], lookup);
    assert.equal(rows.length, updates.length + 1);
    for (let i = 0; i <= updates.length; i++) assert.equal(await service.deliverNext(), true);
    assert.deepEqual(
      forwarded.slice(1),
      updates.map((update) => ({ update, registered_customer_id: 'fixture-customer' })),
    );
    assert.equal(rows.length, 0);
  });

  it('restricts contact cards to the customer and excludes unrelated media', async () => {
    const { rows, service } = fixture(async () => new Response(null, { status: 503 }));
    const base = {
      business_connection_id: 'fixture-id',
      from: { id: 401 },
      chat: { id: 401, type: 'private' },
    };
    const contact = { user_id: 401, phone_number: '+998901234567' };
    const other = { ...contact, user_id: 402 };
    await service.capture(
      [
        { update_id: 30, business_message: { ...base, contact: { ...contact, vcard: 'private' } } },
        { update_id: 31, business_message: { ...base, contact: other } },
        { update_id: 32, business_message: { ...base, contact, forward_origin: { type: 'user' } } },
        { update_id: 33, business_message: { ...base, voice: {} } },
        { update_id: 38, business_message: { ...base, contact: other, caption: 'Contact' } },
        { update_id: 39, edited_business_message: { ...base, contact, sender_chat: { id: 401 } } },
        {
          update_id: 40,
          message: {
            chat: { type: 'supergroup', id: -100111 },
            message_thread_id: 1,
            contact,
            caption: 'Contact',
          },
        },
        {
          update_id: 34,
          message: { chat: { type: 'supergroup', id: -100111 }, video_note: { file_id: 'round' } },
        },
        {
          update_id: 35,
          message: { chat: { type: 'private', id: 401 }, voice: { file_id: 'private' } },
        },
        {
          update_id: 36,
          message: {
            chat: { type: 'supergroup', id: -100222 },
            message_thread_id: 1,
            photo: [{ file_id: 'private' }],
          },
        },
        {
          update_id: 37,
          business_message: {
            ...base,
            business_connection_id: 'blocked',
            video_note: { file_id: 'round' },
          },
        },
      ],
      async (id) => ({ id, user: { id: 900 }, is_enabled: id === 'fixture-id' }),
    );
    assert.deepEqual(
      rows.filter((r) => r.capture_key.endsWith(':message')).map((r) => r.update),
      [{ update_id: 30, business_message: { ...base, contact } }],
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
