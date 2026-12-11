import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


path = Path(__file__).resolve().parents[1] / 'scripts' / 'deploy-crm-database.py'
spec = importlib.util.spec_from_file_location('deploy_crm_database', path)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class CutoverRuntimeTests(unittest.TestCase):
    def test_command_output_is_stripped_text(self):
        self.assertEqual(deploy.output(sys.executable, '-c', "print('  ready  ')"), 'ready')

    def test_new_login_writes_settings_and_pipes_password_and_grants_as_text(self):
        received = []
        execute = deploy.run

        def capture_psql(*cmd, **options):
            self.assertEqual(cmd[:2], ('docker', 'exec'))
            result = execute(sys.executable, '-c', 'import sys; sys.stdout.write(sys.stdin.read())',
                             stdout=subprocess.PIPE, **options)
            received.append(result.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pending = root / '.env.crm.pending'
            with patch.multiple(deploy, ROOT=root, ACTIVE=root / '.env.crm', PENDING=pending,
                                owner_query=Mock(return_value=''), inspect=Mock(return_value='/postgres'),
                                db_setting=Mock(return_value='crm'), run=capture_psql):
                deploy.provision('postgres', 'crm_net')
            settings = pending.read_text().splitlines()
            password = next(line for line in settings if line.startswith('DB_PASS=')).split('"')[1]
            self.assertTrue(password)
            self.assertIn('DB_USER="procare_telegram"', settings)
            self.assertEqual(list(root.iterdir()), [pending])
            self.assertEqual(len(received), 2)
            self.assertEqual(received[0], password + '\n' + password + '\n')
            self.assertIn('GRANT USAGE ON SCHEMA telegram TO procare_telegram;', received[1])

    def test_failed_settings_replacement_preserves_previous_file_and_original_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pending = root / '.env.crm.pending'
            pending.write_text('previous\n')
            with patch.multiple(deploy, ROOT=root, PENDING=pending), \
                    patch.object(deploy.os, 'replace', side_effect=OSError('replace failed')):
                with self.assertRaisesRegex(OSError, 'replace failed'):
                    deploy.store_settings({'DB_USER': 'procare_telegram'})
            self.assertEqual(pending.read_text(), 'previous\n')
            self.assertEqual(list(root.iterdir()), [pending])


class CutoverRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.copy = Mock(side_effect=lambda *a: self.events.append(a[-1]))
        self.state = Mock(return_value=False)
        self.clients = Mock(return_value='0')
        mocks = patch.multiple(
            deploy, network=Mock(return_value='bot_net'), active=self.state,
            owner_query=self.clients, copy_storage=self.copy,
            backup=lambda _: self.events.append('backup'),
            run=lambda *a: self.events.append('restart' if a[1] == 'start' else 'stop'),
        )
        mocks.start()
        self.addCleanup(mocks.stop)

    def move(self):
        deploy.move_storage('image', path, 'crm_db', 'old_db', 'crm_net', 'old_bot')

    def test_dry_run_precedes_downtime_and_backup_precedes_apply(self):
        self.move()
        self.assertEqual(self.events, ['--check', 'stop', 'backup', '--apply'])

    def test_failed_rehearsal_leaves_the_old_bot_running(self):
        self.copy.side_effect = RuntimeError('schema mismatch')
        with self.assertRaisesRegex(RuntimeError, 'schema mismatch'):
            self.move()
        self.assertEqual(self.events, [])

    def test_another_writer_prevents_copy_and_restores_old_bot(self):
        self.clients.return_value = '1'
        with self.assertRaisesRegex(RuntimeError, 'other client'):
            self.move()
        self.assertEqual(self.events, ['--check', 'stop', 'restart'])

    def test_copy_failure_restarts_only_if_target_confirms_rollback(self):
        self.copy.side_effect = [None, RuntimeError('connection lost')]
        with self.assertRaisesRegex(RuntimeError, 'connection lost'):
            self.move()
        self.assertEqual(self.events, ['stop', 'backup', 'restart'])

    def test_lost_commit_response_cannot_restart_the_old_writer(self):
        self.state.return_value = True
        self.copy.side_effect = [None, RuntimeError('connection lost')]
        with self.assertRaisesRegex(RuntimeError, 'connection lost'):
            self.move()
        self.assertEqual(self.events, ['stop', 'backup'])

    def test_unknown_activation_state_keeps_old_writer_stopped(self):
        self.state.side_effect = RuntimeError('CRM unavailable')
        self.copy.side_effect = [None, RuntimeError('connection lost')]
        with self.assertRaisesRegex(RuntimeError, 'CRM unavailable'):
            self.move()
        self.assertEqual(self.events, ['stop', 'backup'])
