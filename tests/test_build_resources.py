import math
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import test_isolated_test_runner as existing


class BuildResourceTests(unittest.TestCase):
    def fixture(self):
        f = existing.IsolatedRunnerTests(methodName='runTest')
        f.setUp()
        self.addCleanup(f.doCleanups)
        return f

    def test_explicit_cpu_and_deadline_reach_the_owned_test_processes(self):
        f = self.fixture()
        runner = existing.isolated.IsolatedTestRunner(f.root, f.source, 'fresh_build_test', 'app', f.steps,
            run_id='9' * 32, memory_file=f.memory, ready_attempts=1, database_cpus=1, timeout_seconds=7200)
        f.runner = runner
        f.docker = existing.DockerBoundary(f, runner)
        calls = []
        def capture(args, **kwargs):
            if args[:2] == ['docker', 'run'] and '-d' not in args:
                calls.append(kwargs['timeout'])
            return f.docker(args, **kwargs)
        with patch.object(existing.isolated.subprocess, 'run', side_effect=capture):
            self.assertEqual(runner.run(), 0)
        db = next(c for c in f.docker.calls if c[:2] == ['docker', 'run'] and '-d' in c)
        self.assertIn('--cpus=1', db)
        self.assertIn('--memory=512m', db)
        self.assertEqual(calls, [7200])
        self.assertFalse(f.docker.database or f.docker.network or f.docker.node)

    def test_old_defaults_are_preserved(self):
        f = self.fixture()
        self.assertEqual(f.runner.database_cpus, 0.4)
        self.assertEqual(f.runner.timeout_seconds, 3600)

    def test_invalid_resources_are_rejected_before_external_commands(self):
        f = self.fixture()
        invalid = [dict(database_cpus=x) for x in [True, False, 0, -1, 0.09, 1.01, math.nan, math.inf, '1']]
        invalid += [dict(timeout_seconds=x) for x in [True, False, 0, -1, 299, 14401, 3600.5, '7200']]
        for options in invalid:
            with self.subTest(options=options), patch.object(existing.isolated.subprocess, 'run') as command:
                with self.assertRaises(ValueError):
                    existing.isolated.IsolatedTestRunner(f.root, f.source, 'fresh_build_test', 'app', f.steps, **options)
                command.assert_not_called()

    def test_cli_rejects_invalid_limits_before_deployment_inspection(self):
        f = self.fixture()
        script = Path(__file__).resolve().parents[1] / 'scripts/server-build.py'
        cases = [(['--test-database-cpus', 'nan'], 'процессорного ядра'),
                 (['--test-database-cpus', '1.01'], 'процессорного ядра'),
                 (['--checks-timeout', '299'], 'Срок проверки'),
                 (['--checks-timeout', '14401'], 'Срок проверки')]
        for options, message in cases:
            with self.subTest(options=options):
                result = subprocess.run([sys.executable, str(script), '--deployment-root', str(f.root), *options],
                    capture_output=True, text=True, encoding='utf-8', timeout=20,
                    env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stdout)
                self.assertFalse((f.root / 'private-inbox').exists())

    def test_valid_boundaries(self):
        f = self.fixture()
        for cpu in [0.1, 0.4, 0.8, 1]:
            for deadline in [300, 3600, 7200, 14400]:
                with self.subTest(cpu=cpu, deadline=deadline):
                    runner = existing.isolated.IsolatedTestRunner(f.root, f.source, 'fresh_build_test', 'app', f.steps,
                        database_cpus=cpu, timeout_seconds=deadline)
                    self.assertEqual(runner.database_cpus, cpu)
                    self.assertEqual(runner.timeout_seconds, deadline)
