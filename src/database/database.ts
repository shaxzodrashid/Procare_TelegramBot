import { readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import knex, { type Knex } from 'knex';

import type { AppConfig } from '../config/index.js';

export const createDatabase = (config: AppConfig['database']): Knex =>
  knex({
    client: 'pg',
    ...(config.schema === 'telegram' ? { searchPath: ['telegram', 'pg_catalog'] } : {}),
    connection: {
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.name,
      application_name: 'procare-telegram',
      ssl: config.ssl ? { rejectUnauthorized: config.schema === 'telegram' } : false,
    },
    pool: {
      min: config.poolMin,
      max: config.poolMax,
    },
    acquireConnectionTimeout: config.acquireTimeoutMs,
  });

export const verifySharedDatabase = async (database: Knex): Promise<void> => {
  const state = await database('telegram.storage_state')
    .where({ version: 1 })
    .first('activated_at');
  if (!state?.activated_at) {
    throw new Error('Telegram storage has not been activated in the CRM database');
  }
  await database.raw('SELECT 1 FROM telegram.registration_profiles LIMIT 0');
};

interface RuntimeMigration {
  path: string;
  storedName: string;
}

const createStableMigrationSource = (
  migrationsDirectory: string,
  runtimeExtension: string,
): Knex.MigrationSource<RuntimeMigration> => ({
  async getMigrations() {
    const files = await readdir(migrationsDirectory);
    return files
      .filter((file) => extname(file) === `.${runtimeExtension}`)
      .sort()
      .map((file) => ({
        path: join(migrationsDirectory, file),
        storedName: `${basename(file, extname(file))}.ts`,
      }));
  },

  getMigrationName(migration) {
    return migration.storedName;
  },

  async getMigration(migration) {
    return (await import(pathToFileURL(migration.path).href)) as Knex.Migration;
  },
});

export const migrateDatabase = async (database: Knex): Promise<void> => {
  const { rows } = (await database.raw(
    `SELECT atttypid = 'pg_catalog.uuid'::regtype AS crm
     FROM pg_catalog.pg_attribute
     WHERE attrelid = pg_catalog.to_regclass('public.users') AND attname = 'id' AND NOT attisdropped`,
  )) as { rows: Array<{ crm: boolean }> };
  if (rows[0]?.crm) {
    throw new Error('Standalone Telegram migrations cannot run on the CRM database');
  }

  const migrationsDirectory = join(__dirname, 'migrations');
  const extension = extname(__filename);

  const hasTable = await database.schema.hasTable('knex_migrations');
  if (hasTable) {
    await database('knex_migrations')
      .where('name', 'like', '%.js')
      .update({
        name: database.raw("replace(name, '.js', '.ts')"),
      });
  }

  await database.migrate.latest({
    tableName: 'knex_migrations',
    migrationSource: createStableMigrationSource(migrationsDirectory, extension.slice(1)),
  });
};
