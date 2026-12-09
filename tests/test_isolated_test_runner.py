import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('isolated_test_runner', Path(__file__).resolve().parents[1] / 'scripts/isolated_test_runner.py')
isolated = importlib.util.module_from_spec(spec)
spec.loader.exec_module(isolated)


class DockerBoundary:
    def __init__(self, case, runner):
        self.case, self.runner = case, runner
        self.calls = []
        self.network = self.database = self.node = False
        self.db_id, self.node_id, self.network_id = 'a' * 64, 'b' * 64, 'c' * 64
        self.exit_code = 0
        self.never_ready = self.foreign_cleanup = self.cleanup_after_test = False
        self.node_values, self.sql = {}, ''

    def __call__(self, args, **kwargs):
        self.calls.append(args)
        output, error, code = b'', b'', 0
        label = {'io.shturman.test-run': self.runner.run_id}
        if args[:2] == ['docker', 'inspect']:
            name = args[2]
            is_db = name in (self.runner.db_name, self.db_id)
            exists = self.database if is_db else self.node
            if not exists:
                return subprocess.CompletedProcess(args, 1, b'', b'No such object')
            foreign = is_db and self.foreign_cleanup and self.cleanup_after_test
            output = json.dumps([{'Id': self.db_id if is_db else self.node_id, 'Name': '/' + (self.runner.db_name if is_db else self.runner.node_name), 'Config': {'Labels': label if not foreign else {'io.shturman.test-run': 'another'}}, 'State': {'Running': True}}]).encode()
        elif args[:3] == ['docker', 'network', 'inspect']:
            if not self.network:
                return subprocess.CompletedProcess(args, 1, b'', b'No such network')
            output = json.dumps([{'Id': self.network_id, 'Name': self.runner.network_name, 'Labels': label, 'Containers': {'foreign': {}} if self.foreign_cleanup and self.cleanup_after_test else {}}]).encode()
        elif args[:3] == ['docker', 'network', 'create']:
            self.network = True
            self.case.assertNotIn('--internal', args)
            output = self.network_id.encode()
        elif args[:2] == ['docker', 'run']:
            self.case.assertIn('--network', args)
            self.case.assertEqual(args[args.index('--network') + 1], self.runner.network_name)
            self.case.assertNotIn('--publish', args)
            self.case.assertNotIn('-p', args)
            if '-d' in args:
                self.database = True
                output = self.db_id.encode()
            else:
                self.node = True
                self.node_values = dict(line.split('=', 1) for line in Path(args[args.index('--env-file') + 1]).read_text().splitlines())
                kwargs['stdout'].write(b'Tests 1667 passed\n')
                code = self.exit_code
                self.node = False  # --rm removes even an unsuccessfully completed test container.
                self.cleanup_after_test = True
        elif args[:2] == ['docker', 'exec']:
            self.case.assertIn(args[3] if args[2] == '-i' else args[2], (self.runner.db_name, self.db_id))
            if 'pg_isready' in args:
                self.case.assertIn('-h', args)
                self.case.assertEqual(args[args.index('-h') + 1], '127.0.0.1')
                code = 1 if self.never_ready else 0
            elif 'psql' in args:
                self.sql = kwargs['input'].decode()
            else:
                raise AssertionError('Unexpected database command')
        elif args[:2] == ['docker', 'stop']:
            self.case.assertIn(args[-1], (self.db_id, self.node_id))
        elif args[:2] == ['docker', 'rm']:
            self.case.assertEqual(args[-1], self.db_id)
            self.database = False
        elif args[:3] == ['docker', 'network', 'rm']:
            self.case.assertEqual(args[-1], self.network_id)
            self.network = False
        else:
            raise AssertionError('Unexpected external command: ' + args[0])
        return subprocess.CompletedProcess(args, code, output, error)


class IsolatedRunnerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='shturman isolated ')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = self.root / 'source'; self.source.mkdir()
        (self.source / 'package.json').write_text('{}')
        (self.root / '.env').write_text('DATABASE_URL=postgresql://app:production-password@db/live\nYANDEX_DIRECT_CLIENT_SECRET=production-secret-never-copy\n')
        self.memory = self.root / 'meminfo'
        self.memory.write_text('MemAvailable: 2097152 kB\nSwapFree: 1048576 kB\n')
        self.steps = 'npm ci --no-fund && npm test && npm run lint && npm run build && npm run typecheck && npm prune --omit=dev'
        self.runner = isolated.IsolatedTestRunner(self.root, self.source, 'fresh_build_test', 'app', self.steps, run_id='9' * 32, memory_file=self.memory, ready_attempts=1)
        self.docker = DockerBoundary(self, self.runner)

    def run_checks(self):
        with patch.object(isolated.subprocess, 'run', side_effect=self.docker), patch('builtins.print'):
            return self.runner.run()

    def test_isolated_database_and_full_steps(self):
        self.assertEqual(self.run_checks(), 0)
        self.assertIn('NOSUPERUSER NOCREATEDB NOCREATEROLE', self.docker.sql)
        self.assertIn('"app"', self.docker.sql)
        self.assertIn('"fresh_build_test"', self.docker.sql)
        node = next(command for command in self.docker.calls if command[:2] == ['docker', 'run'] and '-d' not in command)
        self.assertEqual(node[-1], self.steps)
        self.assertIn('--memory=1024m', node)
        self.assertIn('--memory-swap=1536m', node)
        self.assertIn('--cpus=0.6', node)
        self.assertIn(f'type=bind,src={self.source},dst=/app', node)
        self.assertFalse(self.docker.database or self.docker.node or self.docker.network)

    def test_secrets_and_urls_belong_only_to_test_environment(self):
        self.assertEqual(self.run_checks(), 0)
        values = self.docker.node_values
        self.assertTrue(values['TEST_DATABASE_URL'].endswith('/fresh_build_test'))
        self.assertNotEqual(values['DATABASE_URL'], values['TEST_DATABASE_URL'])
        self.assertEqual(values['AD_SPENDING_ENABLED'], 'false')
        self.assertEqual(len(values['AUTH_SECRET']), 64)
        self.assertNotEqual(values['YANDEX_DIRECT_CLIENT_SECRET'], 'production-secret-never-copy')
        self.assertNotIn('production-password', json.dumps(values))
        self.assertNotIn('production-secret-never-copy', json.dumps(self.docker.calls))

    def test_failed_tests_keep_their_exit_code_and_clean_resources(self):
        self.docker.exit_code = 42
        self.assertEqual(self.run_checks(), 42)
        self.assertFalse(self.docker.database or self.docker.network)

    def test_disappeared_auto_removed_container_is_not_removed_twice(self):
        self.assertEqual(self.run_checks(), 0)
        self.assertFalse(any(command[:2] == ['docker', 'rm'] and command[-1] == self.docker.node_id for command in self.docker.calls))

    def test_foreign_object_is_not_stopped_or_removed(self):
        self.docker.foreign_cleanup = True
        self.assertNotEqual(self.run_checks(), 0)
        self.assertTrue(self.docker.database)
        self.assertFalse(any(command[:2] in (['docker', 'stop'], ['docker', 'rm']) for command in self.docker.calls))

    def test_cleanup_error_does_not_replace_original_failure(self):
        self.docker.exit_code = 42; self.docker.foreign_cleanup = True
        self.assertEqual(self.run_checks(), 42)

    def test_database_readiness_is_bounded_and_no_tests_start_on_failure(self):
        self.docker.never_ready = True
        self.assertNotEqual(self.run_checks(), 0)
        self.assertFalse(any(command[:2] == ['docker', 'run'] and '-d' not in command for command in self.docker.calls))
        self.assertEqual(self.docker.sql, '')
        self.assertFalse(self.docker.database or self.docker.network)

    def test_existing_object_is_not_reused_or_removed(self):
        self.docker.database = True
        self.assertNotEqual(self.run_checks(), 0)
        self.assertTrue(self.docker.database)
        self.assertFalse(any(command[:2] in (['docker', 'run'], ['docker', 'stop'], ['docker', 'rm']) for command in self.docker.calls))

    def test_insufficient_memory_stops_before_docker(self):
        self.memory.write_text('MemAvailable: 1000 kB\nSwapFree: 0 kB\n')
        self.assertNotEqual(self.run_checks(), 0)
        self.assertEqual(self.docker.calls, [])

    def test_lowercase_missing_object_is_a_normal_absence(self):
        response = subprocess.CompletedProcess([], 1, b'[]', b'error: no such object: own-test-container')
        with patch.object(isolated.subprocess, 'run', return_value=response):
            self.assertIsNone(self.runner._inspect('own-test-container'))

    def test_source_with_private_settings_is_rejected(self):
        (self.source / '.env').write_text('AUTH_SECRET=must-not-be-mounted')
        self.assertNotEqual(self.run_checks(), 0)
        self.assertEqual(self.docker.calls, [])

    def test_existing_run_directory_is_not_overwritten(self):
        self.runner.work.mkdir(parents=True)
        marker = self.runner.work / 'marker'; marker.write_text('keep')
        self.assertNotEqual(self.run_checks(), 0)
        self.assertEqual(marker.read_text(), 'keep')
        self.assertEqual(self.docker.calls, [])


if __name__ == '__main__':
    unittest.main()
