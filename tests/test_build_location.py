import importlib.util
import json
from copy import deepcopy
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from test_isolated_test_runner import DockerBoundary

spec = importlib.util.spec_from_file_location('portable_server_build', Path(__file__).resolve().parents[1] / 'scripts/server-build.py')
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class BuildLocationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='shturman portable ')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        (self.root / 'source/scripts').mkdir(parents=True)
        self.script = self.root / 'source/scripts/server-build.py'
        self.script.write_text('# fixture')
        (self.root / 'source/package.json').write_text('{}')
        (self.root / 'compose.yaml').write_text('name: other-install\nservices: {}\n')
        (self.root / '.env').write_text('DATABASE_URL=postgresql://app:fixture-password@db:5432/live\n')
        self.config = {'name': 'other-install', 'networks': {'default': {'name': 'other-install_default'}}, 'services': {'app': {'networks': {'default': None}}, 'db': {'networks': {'default': None}}}}
        self.container_id, self.network_id = 'a' * 64, 'b' * 64
        self.container = {'Id': self.container_id, 'Config': {'Labels': {'com.docker.compose.project': 'other-install', 'com.docker.compose.service': 'db', 'com.docker.compose.project.working_dir': str(self.root), 'com.docker.compose.project.config_files': str(self.root / 'compose.yaml')}, 'Env': ['POSTGRES_USER=other_admin']}, 'State': {'Running': True, 'Health': {'Status': 'healthy'}}, 'NetworkSettings': {'Networks': {'other-install_default': {'NetworkID': self.network_id}}}}
        self.network = {'Id': self.network_id, 'Name': 'other-install_default', 'Labels': {'com.docker.compose.project': 'other-install'}}

    def test_derives_root_from_own_script_in_another_directory(self):
        self.assertEqual(build.deployment_paths(script_path=self.script), (self.root, self.root / 'source', self.root / '.env', self.root / 'compose.yaml'))

    def test_accepts_explicit_root_with_spaces(self):
        self.assertEqual(build.deployment_paths(str(self.root))[0], self.root)

    def test_rejects_missing_layout_before_external_work(self):
        (self.root / 'compose.yaml').unlink()
        with self.assertRaises(ValueError):
            build.deployment_paths(self.root)

    def test_rejects_missing_source(self):
        with self.assertRaises(ValueError):
            build.deployment_paths(self.root / 'source')

    def test_resolves_own_docker_identity(self):
        self.assertEqual(build.validate_deployment(self.root, self.config, self.container, self.network), {'project': 'other-install', 'container': self.container_id, 'network': 'other-install_default', 'admin_user': 'other_admin'})

    def test_rejects_foreign_container_labels(self):
        for field, value in [('com.docker.compose.project', 'reklamny-shturman'), ('com.docker.compose.service', 'app'), ('com.docker.compose.project.working_dir', str(self.root / 'other')), ('com.docker.compose.project.config_files', str(self.root / 'other.yaml'))]:
            container = deepcopy(self.container)
            container['Config']['Labels'][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                build.validate_deployment(self.root, self.config, container, self.network)

    def test_rejects_stopped_or_unhealthy_database(self):
        for state in [{'Running': False, 'Health': {'Status': 'healthy'}}, {'Running': True, 'Health': {'Status': 'starting'}}, {'Running': True}]:
            container = {**self.container, 'State': state}
            with self.subTest(state=state), self.assertRaises(ValueError):
                build.validate_deployment(self.root, self.config, container, self.network)

    def test_rejects_foreign_network(self):
        for change in [{'Name': 'reklamny-shturman_default'}, {'Id': 'c' * 64}, {'Labels': {'com.docker.compose.project': 'another'}}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                build.validate_deployment(self.root, self.config, self.container, {**self.network, **change})

    def test_rejects_app_outside_database_network(self):
        config = deepcopy(self.config)
        config['services']['app']['networks'] = {'other': None}
        with self.assertRaises(ValueError):
            build.validate_deployment(self.root, config, self.container, self.network)

    def test_rejects_untrusted_project_and_admin_names(self):
        for name in ['-other', 'other;touch', '', 'other space']:
            config = {**self.config, 'name': name}
            with self.subTest(name=name), self.assertRaises(ValueError):
                build.validate_deployment(self.root, config, self.container, self.network)
        container = deepcopy(self.container)
        container['Config']['Env'] = ['POSTGRES_USER=-option']
        with self.assertRaises(ValueError):
            build.validate_deployment(self.root, self.config, container, self.network)

    def test_inspection_is_read_only_and_uses_explicit_compose_path(self):
        calls = []
        def fake(args, **kwargs):
            calls.append(args)
            if args[-3:] == ['config', '--format', 'json']:
                output = json.dumps(self.config)
            elif args[-3:] == ['ps', '-q', 'db']:
                output = self.container_id + '\n'
            elif args[:2] == ['docker', 'inspect']:
                output = json.dumps([self.container])
            elif args[:3] == ['docker', 'network', 'inspect']:
                output = json.dumps([self.network])
            else:
                raise AssertionError('Unexpected external command')
            return subprocess.CompletedProcess(args, 0, stdout=output, stderr='')
        with patch.object(build.subprocess, 'run', side_effect=fake):
            context = build.inspect_deployment(self.root, self.root / 'compose.yaml')
        self.assertEqual(context['container'], self.container_id)
        self.assertEqual(len(calls), 4)
        for command in calls[:2]:
            self.assertIn(str(self.root), command)
            self.assertIn(str(self.root / 'compose.yaml'), command)
        self.assertFalse(any('exec' in command or 'run' in command for command in calls))

    def test_multiple_databases_stop_before_inspecting_or_mutating(self):
        responses = [subprocess.CompletedProcess([], 0, stdout=json.dumps(self.config), stderr=''), subprocess.CompletedProcess([], 0, stdout=self.container_id + '\n' + 'c' * 64 + '\n', stderr='')]
        with patch.object(build.subprocess, 'run', side_effect=responses) as external, self.assertRaises(ValueError):
            build.inspect_deployment(self.root, self.root / 'compose.yaml')
        self.assertEqual(external.call_count, 2)

    def test_main_build_uses_isolated_database_and_selected_source(self):
        calls = []
        token = '9' * 32
        name = 'shturman-check-' + token[:20]
        expected = SimpleNamespace(run_id=token, network_name=name, db_name=name + '-db', node_name=name + '-node')
        boundary = DockerBoundary(self, expected)
        boundary.db_id, boundary.node_id, boundary.network_id = 'd' * 64, 'e' * 64, 'f' * 64
        memory = self.root / 'meminfo'
        memory.write_text('MemAvailable: 2097152 kB\nSwapFree: 1048576 kB\n')

        def fake(args, **kwargs):
            calls.append(args)
            if args[0] == 'python3':
                self.assertEqual(kwargs['cwd'], self.root / 'source')
                return subprocess.CompletedProcess(args, 0, stdout='', stderr='')
            if args[-3:] == ['config', '--format', 'json']:
                output = json.dumps(self.config)
            elif args[-3:] == ['ps', '-q', 'db']:
                output = self.container_id + '\n'
            elif args[:2] == ['docker', 'inspect'] and args[2] == self.container_id:
                output = json.dumps([self.container])
            elif args[:3] == ['docker', 'network', 'inspect'] and args[3] == 'other-install_default':
                output = json.dumps([self.network])
            else:
                self.assertFalse(args[:2] == ['docker', 'exec'] and self.container_id in args)
                return boundary(args, **kwargs)
            return subprocess.CompletedProcess(args, 0, stdout=output, stderr='')

        with patch('sys.argv', ['server-build.py', '--deployment-root', str(self.root), '--test-database', 'own_release_test']), patch.object(build.subprocess, 'run', side_effect=fake), patch.object(build.isolated_runner, 'uuid4', return_value=SimpleNamespace(hex=token)), patch('builtins.print'):
            self.assertEqual(build.main(memory_file=memory), 0)
        nodes = [command for command in calls if command[:2] == ['docker', 'run'] and '-d' not in command]
        self.assertEqual(len(nodes), 1)
        node = nodes[0]
        self.assertEqual(node[node.index('--network') + 1], name)
        self.assertNotEqual(node[node.index('--env-file') + 1], str(self.root / '.env'))
        self.assertIn(f'type=bind,src={self.root / "source"},dst=/app', node)
        self.assertIn('npm test', node[-1])
        self.assertIn('npm run build', node[-1])
        self.assertTrue(boundary.node_values['TEST_DATABASE_URL'].endswith('/own_release_test'))
        self.assertNotIn('fixture-password', boundary.node_values['TEST_DATABASE_URL'])
        self.assertEqual(boundary.node_values['AD_SPENDING_ENABLED'], 'false')
        self.assertIn('"app"', boundary.sql)
        self.assertIn('"own_release_test"', boundary.sql)
        self.assertFalse(boundary.database or boundary.node or boundary.network)

    def test_main_does_not_create_database_after_wrong_identity(self):
        container = deepcopy(self.container)
        container['Config']['Labels']['com.docker.compose.project'] = 'another'
        responses = [subprocess.CompletedProcess([], 0, stdout=json.dumps(self.config), stderr=''), subprocess.CompletedProcess([], 0, stdout=self.container_id + '\n', stderr=''), subprocess.CompletedProcess([], 0, stdout=json.dumps([container]), stderr=''), subprocess.CompletedProcess([], 0, stdout=json.dumps([self.network]), stderr='')]
        with patch('sys.argv', ['server-build.py', '--deployment-root', str(self.root)]), patch.object(build.subprocess, 'run', side_effect=responses) as external, patch('builtins.print'):
            self.assertEqual(build.main(), 1)
        self.assertEqual(external.call_count, 4)


if __name__ == '__main__':
    unittest.main()
