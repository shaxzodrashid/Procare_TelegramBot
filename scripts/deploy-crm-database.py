"""Cut over the existing appserver Compose deployment to CRM PostgreSQL."""

from contextlib import suppress
import getpass
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import quote


ROOT = Path(__file__).resolve().parents[1]
ACTIVE = ROOT / '.env.crm'
PENDING = ROOT / '.env.crm.pending'
ROLE = 'procare_telegram'
MIGRATION = '20261211120000_create_telegram_storage.js'
BASE = ['docker', 'compose', '-f', 'docker-compose.yml']
PSQL = ['sh', '-ec', 'exec psql -XqAtw -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"', 'sh']


def run(*cmd, **options):
    return subprocess.run(cmd, check=True, **options)


def output(*cmd, **options):
    return run(*cmd, stdout=subprocess.PIPE, universal_newlines=True, **options).stdout.strip()


def inspect(container, field):
    return output('docker', 'inspect', '--format', field, container)


def db_setting(container, key):
    return output('docker', 'exec', container, 'printenv', key)


def owner_query(container, sql):
    return output('docker', 'exec', '-i', container, *PSQL, '-c', sql)


def active(container):
    # A lost COMMIT response must settle before the old writer can be restarted.
    state = owner_query(container, """SET lock_timeout='15s';
        SELECT activated_at IS NOT NULL FROM telegram.storage_state WHERE version=1 FOR UPDATE""")
    if state not in ('t', 'f'):
        raise RuntimeError('CRM Telegram activation record is missing')
    return state == 't'


def network(container, logical_name):
    names = json.loads(inspect(container, '{{json .NetworkSettings.Networks}}'))
    for name in names:
        label = output('docker', 'network', 'inspect', '--format',
                       '{{index .Labels "com.docker.compose.network"}}', name)
        if label == logical_name:
            return name
    raise RuntimeError(f'{container} is missing its Compose network {logical_name}')


def check_bot_database(command, postgres, shared):
    js = """
      const c=require('./dist/src/config/index.js').loadConfig();
      const db=require('./dist/src/database/database.js').createDatabase(c.database);
      (async()=>{try {
        const {rows:[r]}=await db.raw('select current_database() as db, current_user as login, host(inet_server_addr()) as address');
        console.log(JSON.stringify({...r, enabled:c.api.enabled&&c.bot.enabled, schema:c.database.schema}));
      } finally {await db.destroy();}})().catch(e=>{console.error(e.message);process.exitCode=1;});
    """
    result = json.loads(output(*command, 'node', '-e', js).splitlines()[-1])
    nets = json.loads(inspect(postgres, '{{json .NetworkSettings.Networks}}'))
    addresses = {net.get(key) for net in nets.values() for key in ('IPAddress', 'GlobalIPv6Address')}
    if result['address'] not in addresses or result['db'] != db_setting(postgres, 'POSTGRES_DB'):
        raise RuntimeError('The bot connection points to a different PostgreSQL server or database')
    if shared and not (result['login'] == ROLE and result['enabled'] and result.get('schema') == 'telegram'):
        raise RuntimeError('The candidate must use the dedicated CRM login with polling and the health API enabled')


def shared_compose(env_file):
    return [sys.executable, str(ROOT / 'scripts' / 'deploy-crm-database.py'), 'compose', str(env_file)]


def appserver_compose(settings, args):
    # Compose 2.14 accepts one project --env-file. Keep .env for the project name and
    # published port. The services read their database credentials through env_file.
    with settings.open() as stream:
        network_value = next((line.split('=', 1)[1].strip() for line in stream
                              if line.startswith('TELEGRAM_CRM_NETWORK=')), '')
    if not network_value:
        raise RuntimeError(f'Missing TELEGRAM_CRM_NETWORK in {settings.name}')
    network_name = json.loads(network_value).replace('$$', '$') if network_value.startswith('"') else network_value
    env = {**os.environ, 'TELEGRAM_CRM_NETWORK': network_name,
           'TELEGRAM_CRM_ENV_FILE': str(settings.resolve()),
           'COMPOSE_IGNORE_ORPHANS': 'true', 'COMPOSE_REMOVE_ORPHANS': 'false'}
    return subprocess.call(['docker', 'compose', '--env-file', '.env', '-f', 'docker-compose.appserver.yml',
                            *args], env=env)


def store_settings(settings):
    # Compose expands dollars in double quotes. Escape each value before persisting it.
    staged = tempfile.NamedTemporaryFile('w', dir=ROOT, prefix='.env.crm.', delete=False)
    try:
        with staged:
            for key, value in settings.items():
                escaped = value.replace('\\', '\\\\').replace('"', '\\"').replace('$', '$$')
                staged.write(f'{key}="{escaped}"\n')
            staged.flush()
            os.fsync(staged.fileno())
        os.replace(staged.name, PENDING)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(staged.name)


def provision(crm, net):
    if ACTIVE.exists() and PENDING.exists():
        raise RuntimeError('Both active and pending CRM configurations exist. Check them before continuing.')
    for path in (ACTIVE, PENDING):
        if path.exists():
            path.chmod(0o600)
    attrs = owner_query(crm, """SELECT CASE WHEN rolcanlogin AND NOT
      (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      THEN 'limited' ELSE 'privileged' END FROM pg_roles r WHERE rolname='procare_telegram'""")
    if attrs == 'privileged':
        raise RuntimeError('The existing procare_telegram role is privileged or has memberships. Review it first.')
    if ACTIVE.exists() and not attrs:
        raise RuntimeError('The configured Telegram database login is missing')
    if not ACTIVE.exists() and (not PENDING.exists() or not attrs):
        password = getpass.getpass('Existing procare_telegram password: ') if attrs else secrets.token_hex(32)
        if not password:
            raise RuntimeError('The database login requires a password')
        store_settings(dict(DB_HOST=inspect(crm, '{{.Name}}').lstrip('/'), DB_PORT='5432',
                            DB_NAME=db_setting(crm, 'POSTGRES_DB'), DB_USER=ROLE, DB_PASS=password,
                            DB_SSL=os.getenv('TELEGRAM_DB_SSL', 'false'), DB_SCHEMA='telegram', TELEGRAM_CRM_NETWORK=net))
        if not attrs:
            # psql hashes the password client-side. Both statements commit together.
            run('docker', 'exec', '-i', '-e', 'PGOPTIONS=-c password_encryption=scram-sha-256', crm,
                *PSQL, '-1', '-c', 'CREATE ROLE procare_telegram LOGIN NOSUPERUSER NOCREATEDB '
                'NOCREATEROLE NOREPLICATION NOBYPASSRLS', '-c', r'\password procare_telegram',
                input=password + '\n' + password + '\n', universal_newlines=True)
    run('docker', 'exec', '-i', crm, *PSQL, input="""BEGIN;
SELECT format('GRANT CONNECT ON DATABASE %I TO procare_telegram', current_database()) \\gexec
GRANT USAGE ON SCHEMA telegram TO procare_telegram;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA telegram TO procare_telegram;
REVOKE INSERT, UPDATE, DELETE ON telegram.storage_state, telegram.active_clients,
  telegram.active_employees, telegram.registration_profiles FROM procare_telegram;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA telegram TO procare_telegram;
COMMIT;
""", universal_newlines=True)


def db_url(container, tls=False):
    user = db_setting(container, 'POSTGRES_USER')
    db = db_setting(container, 'POSTGRES_DB')
    password = output('docker', 'exec', container, 'sh', '-ec',
                      'if [ -n "$POSTGRES_PASSWORD_FILE" ]; then cat "$POSTGRES_PASSWORD_FILE"; '
                      'else printf %s "$POSTGRES_PASSWORD"; fi')
    name = inspect(container, '{{.Name}}').lstrip('/')
    url = f'postgresql://{quote(user, safe="")}:{quote(password, safe="")}@{name}:5432/{quote(db, safe="")}'
    return url + ('?sslmode=verify-full' if tls else '')


def copy_storage(image, helper, crm, legacy, crm_net, legacy_net, mode):
    tls = os.getenv('TELEGRAM_DB_SSL', 'false') == 'true'
    env = {**os.environ, 'TELEGRAM_CRM_DB_URL': db_url(crm, tls), 'TELEGRAM_LEGACY_DB_URL': db_url(legacy)}
    runner = output('docker', 'create', '-i', '--network', crm_net,
                    '-e', 'TELEGRAM_CRM_DB_URL', '-e', 'TELEGRAM_LEGACY_DB_URL', '--entrypoint', 'sh',
                    image, '-ec', 'cat > /tmp/copy-telegram-storage.cjs; export NODE_PATH=/app/node_modules; '
                    'exec node /tmp/copy-telegram-storage.cjs "$1"', 'sh', mode, env=env)
    try:
        if legacy_net != crm_net:
            run('docker', 'network', 'connect', legacy_net, runner)
        with helper.open('rb') as script:
            run('docker', 'start', '--attach', '--interactive', runner, stdin=script)
        if inspect(runner, '{{.State.ExitCode}}') != '0':
            raise RuntimeError(f'Telegram storage copy {mode} failed')
    finally:
        run('docker', 'rm', '-f', runner, stdout=subprocess.DEVNULL)


def backup(legacy):
    folder = Path.home() / 'procare-telegram-backups'
    folder.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=folder, prefix='telegram-', suffix='.dump.partial', delete=False) as archive:
        run('docker', 'exec', legacy, 'sh', '-ec',
            'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"', stdout=archive)
        archive.flush()
        os.fsync(archive.fileno())
    with open(archive.name, 'rb') as dump:
        run('docker', 'exec', '-i', legacy, 'pg_restore', '--file=/dev/null', stdin=dump)
    verified = Path(archive.name).with_suffix('')
    Path(archive.name).rename(verified)
    print(f'Verified standalone backup: {verified}', flush=True)


def bot_schema(container):
    return output('docker', 'exec', container, 'sh', '-c', 'printf %s "$DB_SCHEMA"')


def move_storage(image, helper, crm, legacy, crm_net, old_bot):
    legacy_net = network(legacy, 'default')
    copy_storage(image, helper, crm, legacy, crm_net, legacy_net, '--check')
    try:
        if old_bot:
            run(*BASE, 'stop', '-t', '90', 'bot')
        writers = owner_query(legacy, """SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
            AND pid<>pg_backend_pid() AND backend_type='client backend'""")
        if writers != '0':
            raise RuntimeError(f'{writers} other client connection(s) remain on the standalone database')
        backup(legacy)
        copy_storage(image, helper, crm, legacy, crm_net, legacy_net, '--apply')
    except BaseException:
        # COMMIT can succeed even if its response is lost. Only the target can authorize a restart.
        if old_bot and not active(crm):
            run('docker', 'start', old_bot)
            print('Standalone bot restarted. CRM storage is still inactive.', file=sys.stderr)
        raise


def deploy():
    run('git', 'diff', '--quiet', 'HEAD', '--', 'Dockerfile', 'src', 'package*.json', 'docker-compose*.yml',
        'deploy.sh', 'scripts/deploy-crm-database.py', 'scripts/verify-crm-role.sql')
    crm = os.getenv('CRM_POSTGRES_CONTAINER', 'procare_postgres')
    crm_dir = Path(inspect(crm, '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'))
    helper = crm_dir / 'scripts' / 'copy-telegram-storage.js'
    if not helper.is_file() or not (crm_dir / 'migrations' / MIGRATION).is_file():
        if output('git', '-C', crm_dir, 'branch', '--show-current') != 'main':
            raise RuntimeError(f'Update the CRM checkout at {crm_dir} to the Telegram migration release')
        run('git', '-C', crm_dir, 'pull', '--ff-only')
    if not helper.is_file() or not (crm_dir / 'migrations' / MIGRATION).is_file():
        raise RuntimeError(f'CRM migration and import helper are required in {crm_dir}')
    crm_net = network(crm, 'procare_network')
    if owner_query(crm, """SELECT atttypid='uuid'::regtype FROM pg_attribute
        WHERE attrelid=to_regclass('public.users') AND attname='id' AND NOT attisdropped""") != 't':
        raise RuntimeError('Expected the CRM database with UUID customer identifiers')
    if owner_query(crm, "SELECT to_regclass('telegram.storage_state') IS NULL") == 't':
        project = inspect(crm, '{{index .Config.Labels "com.docker.compose.project"}}')
        run('docker', 'compose', '-p', project, 'run', '--build', '--rm', '--no-deps',
            '-e', 'DB_PORT=5432', '--entrypoint', 'node',
            'db-migrate', 'node_modules/knex/bin/cli.js', 'migrate:up', MIGRATION, '--env', 'production', cwd=crm_dir)

    was_active = active(crm)
    old_bot = output(*BASE, 'ps', '-q', 'bot')
    legacy = output(*BASE, 'ps', '-q', 'postgres')
    if legacy and inspect(legacy, '{{.Id}}') == inspect(crm, '{{.Id}}'):
        raise RuntimeError('The standalone and CRM Compose projects resolve to the same PostgreSQL container')
    if was_active and old_bot and bot_schema(old_bot) != 'telegram':
        raise RuntimeError('CRM storage is active while the standalone bot is running. Reconcile both copies first.')
    if was_active and not (old_bot or ACTIVE.exists() or PENDING.exists()):
        raise RuntimeError('CRM storage was already activated outside this deployment. Verify its source first.')
    if not was_active and (ACTIVE.exists() or not legacy or (old_bot and bot_schema(old_bot) == 'telegram')):
        raise RuntimeError('Expected inactive CRM storage and the existing standalone bot database')
    if old_bot:
        check_bot_database(['docker', 'exec', old_bot], crm if was_active else legacy, shared=False)
    managed = ACTIVE.exists() or PENDING.exists()
    provision(crm, crm_net)
    compose = shared_compose(ACTIVE if ACTIVE.exists() else PENDING)
    run(*compose, 'config', '--quiet', 'bot')
    run(*compose, '--profile', 'tools', 'config', '--quiet', 'crm-db-client')
    run(*compose, 'build', 'bot')
    release = output('git', 'rev-parse', 'HEAD')
    image = output(*compose, 'config', '--images', 'bot')
    with (ROOT / 'scripts' / 'verify-crm-role.sql').open('rb') as sql:
        run(*compose, '--profile', 'tools', 'run', '--rm', '-T', '--no-deps', 'crm-db-client', stdin=sql)
    # Validate the actual candidate configuration without starting a second Telegram poller.
    check_bot_database([*compose, 'run', '--rm', '-T', '--no-deps', 'bot'], crm, shared=True)

    if not was_active:
        move_storage(image, helper, crm, legacy, crm_net, old_bot)
    if not active(crm):
        raise RuntimeError('CRM did not confirm storage activation')
    if PENDING.exists():
        PENDING.replace(ACTIVE)
    run('sh', './deploy.sh', 'up', env={**os.environ, 'TELEGRAM_DATABASE_MODE': 'crm',
                                       'DEPLOY_PREBUILT_COMMIT': release})
    run(*shared_compose(ACTIVE), 'exec', '-T', 'bot', 'node', '-e', RUNTIME_CHECK)
    if legacy and (not was_active or managed):
        run('docker', 'stop', legacy)
    print(f'Verified Telegram release {release} on {ROLE}.', flush=True)


RUNTIME_CHECK = """
const c=require('./dist/src/config/index.js').loadConfig();
const {createDatabase,verifySharedDatabase}=require('./dist/src/database/database.js');
const db=createDatabase(c.database);
(async()=>{try {
  await verifySharedDatabase(db);
  const {rows:[r]}=await db.raw('select current_user, current_schema(), current_database()');
  if(r.current_user!=='procare_telegram'||r.current_schema!=='telegram') throw Error('Unexpected runtime database identity');
  const res=await fetch('http://127.0.0.1:'+c.api.port+'/health',{signal:AbortSignal.timeout(15000)});
  const h=await res.json();
  if(!res.ok||h.status!=='ok'||Object.values(h.checks).some(x=>x.status!=='ok')||
     h.checks.telegram.details?.polling!=='running'||h.checks.telegram.details?.authenticated!==true)
    throw Error('Bot health or Telegram polling check failed: '+JSON.stringify(h.checks));
  console.log(JSON.stringify({...r,polling:h.checks.telegram.details.polling,telegram:h.checks.telegram.details.username}));
} finally {await db.destroy();}})().catch(e=>{console.error(e.message);process.exitCode=1;});
"""


if __name__ == '__main__':
    os.chdir(ROOT)
    for key in ('DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASS', 'DB_NAME', 'DB_SSL', 'DB_SCHEMA', 'TELEGRAM_CRM_NETWORK'):
        os.environ.pop(key, None)
    try:
        if len(sys.argv) > 1:
            if sys.argv[1] != 'compose' or len(sys.argv) < 4:
                sys.exit('Usage: deploy-crm-database.py [compose SETTINGS COMMAND ...]')
            sys.exit(appserver_compose(Path(sys.argv[2]), sys.argv[3:]))
        import fcntl

        lock = Path(output('git', 'rev-parse', '--git-path', 'telegram-db-cutover.lock'))
        with lock.open('a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            deploy()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
