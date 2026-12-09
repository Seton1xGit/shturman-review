import json
import subprocess
import unittest
from unittest.mock import patch

import test_isolated_test_runner as existing


class CleanupWaitTests(unittest.TestCase):
    def fixture(self):
        f = existing.IsolatedRunnerTests(methodName='runTest'); f.setUp()
        self.addCleanup(f.doCleanups)
        f.runner.work.mkdir(parents=True)
        return f

    def test_waits_for_auto_removal_instead_of_racing_docker_rm(self):
        f = self.fixture(); calls = []; waited = []
        def docker(args, **kwargs):
            calls.append(args)
            if args[:2] == ['docker', 'inspect']:
                if waited:
                    return subprocess.CompletedProcess(args, 1, b'', b'No such container')
                row = {'Id': 'b' * 64, 'Name': '/' + f.runner.node_name,
                    'Config': {'Labels': {'io.shturman.test-run': f.runner.run_id}},
                    'HostConfig': {'AutoRemove': True}, 'State': {'Status': 'removing', 'Running': False}}
                return subprocess.CompletedProcess(args, 0, json.dumps([row]).encode(), b'')
            if args[:2] == ['docker', 'stop']:
                return subprocess.CompletedProcess(args, 0, b'', b'')
            if args[:2] == ['docker', 'rm']:
                return subprocess.CompletedProcess(args, 1, b'', b'removal of container is already in progress')
            raise AssertionError('Unexpected command')
        with patch.object(existing.isolated.subprocess, 'run', side_effect=docker), patch.object(existing.isolated.time, 'sleep', side_effect=waited.append):
            f.runner._cleanup_container(f.runner.node_name)
        self.assertEqual(waited, [0.1])
        self.assertFalse(any(c[:2] == ['docker', 'rm'] for c in calls))

    def test_never_claims_cleanup_if_auto_removal_remains_unconfirmed(self):
        f = self.fixture(); calls = []
        row = {'Id': 'b' * 64, 'Name': '/' + f.runner.node_name,
            'Config': {'Labels': {'io.shturman.test-run': f.runner.run_id}},
            'HostConfig': {'AutoRemove': True}, 'State': {'Status': 'removing', 'Running': False}}
        def docker(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, json.dumps([row]).encode() if args[1]=='inspect' else b'', b'')
        with patch.object(existing.isolated.subprocess, 'run', side_effect=docker), patch.object(existing.isolated.time, 'sleep') as sleep:
            with self.assertRaises(RuntimeError):
                f.runner._cleanup_container(f.runner.node_name)
        self.assertEqual(sleep.call_count, 100)
        self.assertFalse(any(c[:2] == ['docker', 'rm'] for c in calls))

    def test_does_not_remove_a_replacement_container_while_waiting(self):
        f = self.fixture(); calls = []; waited = []
        def docker(args, **kwargs):
            calls.append(args)
            row = {'Id': ('c' if waited else 'b') * 64, 'Name': '/' + f.runner.node_name,
                'Config': {'Labels': {'io.shturman.test-run': 'foreign' if waited else f.runner.run_id}},
                'HostConfig': {'AutoRemove': True}, 'State': {'Status': 'removing'}}
            return subprocess.CompletedProcess(args, 0, json.dumps([row]).encode() if args[1]=='inspect' else b'', b'')
        with patch.object(existing.isolated.subprocess, 'run', side_effect=docker), patch.object(existing.isolated.time, 'sleep', side_effect=waited.append):
            with self.assertRaisesRegex(RuntimeError, 'Чужой контейнер'):
                f.runner._cleanup_container(f.runner.node_name)
        self.assertFalse(any(c[:2] == ['docker', 'rm'] for c in calls))
