"""Exercise the actual Compose parser without a Docker daemon or private settings."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class ComposeConfigurationTests(unittest.TestCase):
    compose_file = Path(__file__).resolve().parents[1] / 'compose.yaml'

    def render(self, extra=None):
        values = {'APP_URL': 'http://127.0.0.1:3100', 'DATABASE_URL': 'postgresql://fixture:fixture@db:5432/fixture', 'POSTGRES_PASSWORD': 'fixture-only-password', 'AUTH_SECRET': 'fixture-only-secret', 'TOKEN_ENCRYPTION_KEY': 'fixture-only-key'}
        values.update(extra or {})
        environment = {key: value for key, value in os.environ.items() if key not in values and not key.startswith(('COMPOSE_', 'SHTURMAN_'))}
        with tempfile.TemporaryDirectory(prefix='shturman compose ') as directory:
            env = Path(directory) / 'fixture.env'
            env.write_text(''.join(f'{key}={value}\n' for key, value in values.items()), encoding='utf-8')
            return subprocess.run(['docker', 'compose', '--project-directory', directory, '--env-file', str(env), '--file', str(self.compose_file), 'config', '--format', 'json'], env=environment, capture_output=True, text=True, timeout=30)

    def config(self, extra=None):
        result = self.render(extra)
        self.assertEqual(result.returncode, 0, 'Compose must accept fixture configuration')
        return json.loads(result.stdout)

    def assert_port(self, config, service, published, target):
        ports = config['services'][service]['ports']
        self.assertEqual(len(ports), 1)
        self.assertEqual(ports[0]['host_ip'], '127.0.0.1')
        self.assertEqual(str(ports[0]['published']), str(published))
        self.assertEqual(ports[0]['target'], target)

    def test_existing_defaults_remain_unchanged(self):
        config = self.config()
        self.assertEqual(config['name'], 'reklamny-shturman')
        for service in ('app', 'worker'):
            self.assertEqual(config['services'][service]['image'], 'reklamny-shturman-app:0.1.0')
            self.assertEqual(config['services'][service]['environment']['AD_SPENDING_ENABLED'], 'false')
        self.assert_port(config, 'app', 3100, 3000)
        self.assert_port(config, 'db', 55432, 5432)

    def test_another_instance_gets_own_project_image_network_volume_and_ports(self):
        config = self.config({'COMPOSE_PROJECT_NAME': 'shturman-other', 'SHTURMAN_APP_IMAGE': 'shturman-other-app:check', 'SHTURMAN_APP_PORT': '13100', 'SHTURMAN_DB_PORT': '15432'})
        self.assertEqual(config['name'], 'shturman-other')
        self.assertEqual(config['networks']['default']['name'], 'shturman-other_default')
        self.assertEqual(config['volumes']['database']['name'], 'shturman-other_database')
        for service in ('app', 'worker'):
            self.assertEqual(config['services'][service]['image'], 'shturman-other-app:check')
            self.assertEqual(config['services'][service]['environment']['AD_SPENDING_ENABLED'], 'false')
        self.assert_port(config, 'app', 13100, 3000)
        self.assert_port(config, 'db', 15432, 5432)

    def test_empty_optional_values_use_defaults(self):
        config = self.config({'SHTURMAN_APP_IMAGE': '', 'SHTURMAN_APP_PORT': '', 'SHTURMAN_DB_PORT': ''})
        self.assertEqual(config['services']['app']['image'], 'reklamny-shturman-app:0.1.0')
        self.assert_port(config, 'app', 3100, 3000)
        self.assert_port(config, 'db', 55432, 5432)

    def test_invalid_application_port_is_rejected(self):
        self.assertNotEqual(self.render({'SHTURMAN_APP_PORT': 'invalid'}).returncode, 0)

    def test_invalid_database_port_is_rejected(self):
        self.assertNotEqual(self.render({'SHTURMAN_DB_PORT': 'invalid'}).returncode, 0)


if __name__ == '__main__':
    unittest.main()
