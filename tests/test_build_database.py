import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

spec = importlib.util.spec_from_file_location('server_build', Path(__file__).resolve().parents[1] / 'scripts/server-build.py')
module = importlib.util.module_from_spec(spec)
with patch('sys.argv', ['server-build.py']), patch('subprocess.run', side_effect=AssertionError('Import must not start external processes')) as external:
    spec.loader.exec_module(module)
    external.assert_not_called()


class BuildDatabaseTests(unittest.TestCase):
    url = 'postgresql://app:fixture-password@db:5432/live?sslmode=require'

    def test_each_build_gets_a_distinct_name(self):
        first, first_url = module.isolated_test_database(self.url)
        second, _ = module.isolated_test_database(self.url)
        self.assertNotEqual(first, second)
        self.assertTrue(first.endswith('_test'))
        self.assertEqual(urlsplit(first_url).path, '/' + first)

    def test_connection_parameters_remain_unchanged(self):
        _, result = module.isolated_test_database(self.url)
        before, after = urlsplit(self.url), urlsplit(result)
        self.assertEqual(before._replace(path=after.path), after)

    def test_an_explicit_fresh_name_is_supported(self):
        name, result = module.isolated_test_database(self.url, 'release_20261130_test')
        self.assertEqual(name, 'release_20261130_test')
        self.assertEqual(urlsplit(result).path, '/release_20261130_test')

    def test_it_rejects_the_application_database_even_if_named_test(self):
        with self.assertRaises(ValueError):
            module.isolated_test_database(self.url.replace('/live?', '/live_test?'), 'live_test')

    def test_encoded_application_database_cannot_be_reused(self):
        with self.assertRaises(ValueError):
            module.isolated_test_database(self.url.replace('/live?', '/%6cive_test?'), 'live_test')

    def test_unsafe_or_non_test_names_are_rejected(self):
        for name in ['live', '', '../live_test', 'db;drop_test', '-option_test', 'a' * 64 + '_test']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                module.isolated_test_database(self.url, name)

    def test_only_postgresql_is_accepted(self):
        for address in ['https://app:fixture@db/live', 'postgresql:///live', 'postgresql://db/live']:
            with self.subTest(address=address), self.assertRaises(ValueError):
                module.isolated_test_database(address)
