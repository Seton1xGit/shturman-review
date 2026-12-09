"""Build and test with a separate PostgreSQL process and bounded resources."""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

_runner_spec = importlib.util.spec_from_file_location('shturman_isolated_build', Path(__file__).with_name('isolated_test_runner.py'))
isolated_runner = importlib.util.module_from_spec(_runner_spec)
_runner_spec.loader.exec_module(isolated_runner)


def deployment_paths(root: str | Path | None = None, script_path: Path | None = None) -> tuple[Path, Path, Path, Path]:
    root = Path(root).resolve() if root is not None else (script_path or Path(__file__)).resolve().parents[2]
    source, env, compose = root / 'source', root / '.env', root / 'compose.yaml'
    if root == Path(root.anchor) or ',' in str(root) or not source.is_dir() or source.resolve() != source:
        raise ValueError('Нужен отдельный каталог развёртывания с собственным source')
    if not all(path.is_file() for path in (env, compose, source / 'package.json')):
        raise ValueError('В каталоге нужны .env, compose.yaml и source/package.json')
    return root, source, env, compose


def validate_deployment(root: Path, config: dict, container: dict, network: dict) -> dict[str, str]:
    try:
        project, network_name = config['name'], config['networks']['default']['name']
        labels, state = container['Config']['Labels'], container['State']
        if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,62}', project) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,254}', network_name):
            raise ValueError()
        if labels.get('com.docker.compose.project') != project or labels.get('com.docker.compose.service') != 'db':
            raise ValueError()
        if Path(labels['com.docker.compose.project.working_dir']).resolve() != root or labels['com.docker.compose.project.config_files'] != str(root / 'compose.yaml'):
            raise ValueError()
        if state.get('Running') is not True or state.get('Health', {}).get('Status') != 'healthy':
            raise ValueError()
        for service in ('app', 'db'):
            if 'default' not in config['services'][service].get('networks', {}):
                raise ValueError()
        if network['Name'] != network_name or network.get('Labels', {}).get('com.docker.compose.project') != project:
            raise ValueError()
        if container['NetworkSettings']['Networks'][network_name]['NetworkID'] != network['Id']:
            raise ValueError()
        if not re.fullmatch(r'[0-9a-f]{64}', container['Id']) or not re.fullmatch(r'[0-9a-f]{64}', network['Id']):
            raise ValueError()
        admins = [item.split('=', 1)[1] for item in container['Config']['Env'] if item.startswith('POSTGRES_USER=')]
        if len(admins) != 1 or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}', admins[0]):
            raise ValueError()
        return {'project': project, 'container': container['Id'], 'network': network_name, 'admin_user': admins[0]}
    except (KeyError, TypeError, AttributeError, ValueError):
        raise ValueError('Контейнер базы или сеть не подтверждены как собственное здоровое окружение') from None


def inspect_deployment(root: Path, compose: Path) -> dict[str, str]:
    def read(command):
        result = subprocess.run(command, capture_output=True, text=True, timeout=30)
        if result.returncode:
            raise ValueError('Не удалось прочитать собственное окружение Docker Compose; настройки не выводятся')
        return result.stdout

    command = ['docker', 'compose', '--project-directory', str(root), '--file', str(compose)]
    config = json.loads(read(command + ['config', '--format', 'json']))
    ids = read(command + ['ps', '-q', 'db']).split()
    if len(ids) != 1 or not re.fullmatch(r'[0-9a-f]{64}', ids[0]):
        raise ValueError('Нужен ровно один работающий контейнер собственной базы')
    containers = json.loads(read(['docker', 'inspect', ids[0]]))
    network_name = config.get('networks', {}).get('default', {}).get('name')
    if not isinstance(network_name, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,254}', network_name):
        raise ValueError('Не определена собственная общая сеть приложения и базы')
    networks = json.loads(read(['docker', 'network', 'inspect', network_name]))
    if len(containers) != 1 or len(networks) != 1 or containers[0].get('Id') != ids[0]:
        raise ValueError('Неоднозначное окружение Docker')
    return validate_deployment(root, config, containers[0], networks[0])


def isolated_test_database(database_url: str, name: str | None = None) -> tuple[str, str]:
    database = urlsplit(database_url)
    if database.scheme not in ('postgres', 'postgresql') or not database.hostname or not database.username:
        raise ValueError('Для сборки нужен адрес PostgreSQL с отдельной ролью приложения')
    name = name if name is not None else f'shturman_build_{uuid4().hex[:20]}_test'
    if not re.fullmatch(r'[a-z][a-z0-9_]{0,57}_test', name) or name == unquote(database.path.lstrip('/')):
        raise ValueError('Для каждой сборки нужна новая отдельная база с окончанием _test')
    return name, urlunsplit(database._replace(path='/' + name))


def main(*, memory_file: Path = Path('/proc/meminfo')) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--checks-only', action='store_true', help='Run all code checks without rebuilding or pruning modules')
    parser.add_argument('--test-database', help='Name for a new test database; it must not exist yet')
    parser.add_argument('--deployment-root', help='Directory containing compose.yaml, .env and source; inferred from this script by default')
    parser.add_argument('--test-database-cpus', type=float, default=0.4, help='CPU limit of the separate test database, from 0.1 to 1')
    parser.add_argument('--checks-timeout', type=int, default=3600, help='Overall check deadline in seconds, from 300 to 14400')
    arguments = parser.parse_args()
    steps = 'npm ci --no-fund && npm test -- --no-file-parallelism --maxWorkers=1 --testTimeout=120000 --hookTimeout=120000 && npm run lint'
    steps += ' && npm run typecheck' if arguments.checks_only else ' && npm run build && npm run typecheck && npm prune --omit=dev --legacy-peer-deps --no-save --no-fund'
    try:
        isolated_runner.validate_resources(arguments.test_database_cpus, arguments.checks_timeout)
        root, source, env_path, compose = deployment_paths(arguments.deployment_root)
        values = dict(line.split('=', 1) for line in env_path.read_text().splitlines() if '=' in line and not line.lstrip().startswith('#'))
        database_name, _ = isolated_test_database(values['DATABASE_URL'], arguments.test_database)
        database = urlsplit(values['DATABASE_URL'])
        owner = unquote(database.username or '')
        if database.hostname != 'db' or database.port not in (None, 5432) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}', owner):
            raise ValueError('DATABASE_URL должен вести на db:5432 в собственной сети с отдельной ролью приложения')
        inspect_deployment(root, compose)
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired) as error:
        print(str(error) if isinstance(error, ValueError) else 'Не удалось прочитать каталог или настройки развёртывания')
        return 1
    python_checks = subprocess.run(['python3', '-m', 'unittest', 'discover', '-s', str(source / 'tests'), '-p', 'test_*.py'], cwd=source)
    if python_checks.returncode:
        return python_checks.returncode
    runner = isolated_runner.IsolatedTestRunner(root, source, database_name, owner, steps, memory_file=memory_file,
        database_cpus=arguments.test_database_cpus, timeout_seconds=arguments.checks_timeout)
    log_path = root / 'build.log'
    result = runner.run()
    if result:
        print('Сборка не завершена. Каталог изолированной проверки: ' + str(runner.work))
        return result
    lines = log_path.read_text(errors='replace').splitlines()
    for line in lines:
        if any(word in line for word in ('Test Files', 'Tests ', 'Compiled successfully', 'Finished TypeScript', '> eslint', '> tsc', 'vulnerabilities')):
            print(line)
    print('Server checks and build completed; detailed log is kept locally on the server')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
