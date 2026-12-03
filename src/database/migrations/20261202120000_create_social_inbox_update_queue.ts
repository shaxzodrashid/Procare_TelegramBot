import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('social_inbox_update_queue', (table) => {
    table.bigIncrements('id');
    table.text('capture_key').notNullable().unique();
    table.jsonb('update').notNullable();
    table.uuid('registered_customer_id').nullable();
    table.integer('attempts').notNullable().defaultTo(0);
    table.boolean('failed').notNullable().defaultTo(false);
    table.integer('last_status').nullable();
    table.timestamp('available_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.index(['failed', 'id']);
  });
}

export async function down(knex: Knex): Promise<void> {
  if (await knex('social_inbox_update_queue').first('id')) {
    throw new Error('Preserve queued Telegram updates with a forward migration');
  }
  await knex.schema.dropTable('social_inbox_update_queue');
}
