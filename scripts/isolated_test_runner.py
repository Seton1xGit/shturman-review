"""Build with a disposable PostgreSQL process, never with the deployed database."""
import base64
import json
import math
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import time
from uuid import uuid4

NODE_IMAGE = 'node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5'
POSTGRES_IMAGE = 'postgres:17-alpine@sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7'


def validate_resources(database_cpus, timeout_seconds):
    if type(database_cpus) not in (int, float) or not math.isfinite(database_cpus) or not 0.1 <= database_cpus <= 1:
        raise ValueError('Тестовой базе можно выделить от 0.1 до 1 процессорного ядра')
    if type(timeout_seconds) is not int or not 300 <= timeout_seconds <= 14400:
        raise ValueError('Срок проверки должен быть целым числом от 300 до 14400 секунд')
    return database_cpus, timeout_seconds


class IsolatedTestRunner:
    def __init__(self, root: Path, source: Path, database_name: str, owner: str, steps: str,
                 *, run_id: str | None = None, memory_file: Path = Path('/proc/meminfo'), ready_attempts: int = 60,
                 database_cpus: float = 0.4, timeout_seconds: int = 3600):
        self.database_cpus, self.timeout_seconds = validate_resources(database_cpus, timeout_seconds)
        self.root, self.source = Path(root).resolve(), Path(source).resolve()
        self.run_id = run_id or uuid4().hex
        if not re.fullmatch(r'[0-9a-f]{32}', self.run_id):
            raise ValueError('Неверный номер проверки')
        if not re.fullmatch(r'[a-z][a-z0-9_]{0,57}_test', database_name) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}', owner) or owner == 'shturman_test_admin':
            raise ValueError('Нужны отдельная тестовая база и ограниченная роль')
        if type(ready_attempts) is not int or not 1 <= ready_attempts <= 120:
            raise ValueError('Неверный срок ожидания тестовой базы')
        self.database_name, self.owner, self.steps = database_name, owner, steps
        self.memory_file, self.ready_attempts = Path(memory_file), ready_attempts
        self.network_name = 'shturman-check-' + self.run_id[:20]
        self.db_name, self.node_name = self.network_name + '-db', self.network_name + '-node'
        self.work = self.root / 'private-inbox' / ('build-check-' + self.run_id)
        self.log_path = self.root / 'build.log'
        self.started_network = self.started_db = self.started_node = False
        self.db_id = self.network_id = None
        self.cleanup_errors = []

    def _private_write(self, path: Path, value: str):
        path.write_text(value, encoding='utf-8'); path.chmod(0o600)

    def _checked(self, command, *, data=None, timeout=60):
        result = subprocess.run(command, input=data, capture_output=True, timeout=timeout)
        if result.returncode:
            self._private_write(self.work / 'docker-error.log', (result.stdout + result.stderr).decode(errors='replace'))
            raise RuntimeError('Команда Docker не выполнена; подробности сохранены закрыто')
        return result.stdout

    def _inspect(self, name: str, *, network=False):
        command = ['docker', 'network', 'inspect', name] if network else ['docker', 'inspect', name]
        result = subprocess.run(command, capture_output=True, timeout=30)
        if result.returncode:
            message = result.stderr.lower()
            if b'no such' in message or b'not found' in message:
                return None
            if self.work.is_dir():
                self._private_write(self.work / 'inspect-error.log', (result.stdout + result.stderr).decode(errors='replace'))
            raise RuntimeError('Не удалось проверить принадлежность объекта Docker')
        value = json.loads(result.stdout)
        if not isinstance(value, list) or len(value) != 1 or not isinstance(value[0], dict):
            raise RuntimeError('Неоднозначный объект Docker')
        return value[0]

    def _capacity(self):
        if self.source != self.root / 'source' or not self.source.is_dir() or self.log_path.is_symlink():
            raise ValueError('Неверный каталог исходников или журнала')
        if (self.source / '.env').exists():
            raise ValueError('Уберите закрытый source/.env из исходников перед сборкой')
        fields = {}
        for line in self.memory_file.read_text().splitlines():
            if line.startswith(('MemAvailable:', 'SwapFree:')):
                fields[line.split(':', 1)[0]] = int(line.split()[1]) * 1024
        if set(fields) != {'MemAvailable', 'SwapFree'} or any(value < 0 for value in fields.values()):
            raise ValueError('Не удалось проверить свободную память и подкачку')
        if sum(fields.values()) < 1792 * 1024**2:
            raise ValueError('Для сборки нужно не менее 1792 МБ свободной памяти вместе со свободной подкачкой; см. docs/SETUP.md')
        if shutil.disk_usage(self.root).free < 2 * 1024**3:
            raise ValueError('Для сборки нужно не менее 2 ГБ свободного места')

    def _own_container(self, name: str):
        info = self._inspect(name)
        if info is None:
            return None
        if info.get('Name') != '/' + name or info.get('Config', {}).get('Labels', {}).get('io.shturman.test-run') != self.run_id or not re.fullmatch(r'[0-9a-f]{64}', info.get('Id', '')):
            raise RuntimeError('Чужой контейнер: остановка и удаление запрещены')
        return info

    def _cleanup_container(self, name: str):
        info = self._own_container(name)
        if info is None:
            return
        identifier = info['Id']
        state = info.get('State', {})
        if state.get('Status') != 'removing' and state.get('Running', True):
            self._checked(['docker', 'stop', '--time', '20', identifier])
        # Docker removes --rm containers asynchronously; never race that removal.
        for _ in range(100):
            remaining = self._own_container(name)
            if remaining is None:
                return
            if remaining['Id'] != identifier:
                raise RuntimeError('Контейнер заменён во время очистки')
            if remaining.get('HostConfig', {}).get('AutoRemove') or remaining.get('State', {}).get('Status') == 'removing':
                time.sleep(0.1)
                continue
            self._checked(['docker', 'rm', identifier])
            return
        raise RuntimeError('Удаление собственного контейнера ещё не подтверждено')

    def _cleanup_network(self):
        info = self._inspect(self.network_name, network=True)
        if info is None:
            return
        if info.get('Name') != self.network_name or info.get('Labels', {}).get('io.shturman.test-run') != self.run_id or info.get('Containers') or info.get('Id') != self.network_id:
            raise RuntimeError('Сеть чужая или ещё используется: удаление запрещено')
        self._checked(['docker', 'network', 'rm', info['Id']])

    def run(self) -> int:
        exit_code, created_work = 1, False
        error = None
        try:
            self._capacity()
            if not self.work.parent.resolve().is_relative_to(self.root):
                raise ValueError('Каталог проверки выходит за пределы проекта')
            self.work.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            self.work.mkdir(mode=0o700); created_work = True
            if self._inspect(self.db_name) or self._inspect(self.node_name) or self._inspect(self.network_name, network=True):
                raise ValueError('Объект проверки уже существует; прежнее состояние не менялось')
            label = 'io.shturman.test-run=' + self.run_id
            self.started_network = True
            self.network_id = self._checked(['docker', 'network', 'create', '--label', label, self.network_name]).decode().strip()
            if not re.fullmatch(r'[0-9a-f]{64}', self.network_id):
                raise RuntimeError('Не подтверждён номер собственной сети')
            pg_pass, app_pass = secrets.token_hex(32), secrets.token_hex(32)
            pg_env = self.work / 'database.env'
            self._private_write(pg_env, 'POSTGRES_USER=shturman_test_admin\nPOSTGRES_DB=postgres\nPOSTGRES_PASSWORD=' + pg_pass + '\n')
            data = self.work / 'pgdata'; data.mkdir(mode=0o700)
            self.started_db = True
            self._checked(['docker', 'run', '-d', '--name', self.db_name, '--label', label, '--network', self.network_name, '--network-alias', 'db', '--memory=512m', '--memory-swap=768m', f'--cpus={self.database_cpus:g}', '--pids-limit=128', '--env-file', str(pg_env), '--mount', f'type=bind,src={data},dst=/var/lib/postgresql/data', POSTGRES_IMAGE, 'postgres', '-c', 'max_connections=30', '-c', 'shared_buffers=32MB', '-c', 'work_mem=4MB', '-c', 'maintenance_work_mem=32MB'])
            self.db_id = self._own_container(self.db_name)['Id']
            for attempt in range(self.ready_attempts):
                ready = subprocess.run(['docker', 'exec', self.db_id, 'pg_isready', '-h', '127.0.0.1', '-U', 'shturman_test_admin', '-d', 'postgres'], capture_output=True, timeout=10)
                if ready.returncode == 0:
                    break
                if attempt + 1 < self.ready_attempts:
                    time.sleep(1)
            else:
                raise RuntimeError('Тестовая PostgreSQL не готова за установленное время')
            sql = f'CREATE ROLE "{self.owner}" LOGIN PASSWORD \'{app_pass}\' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION; CREATE DATABASE "{self.database_name}" OWNER "{self.owner}";'
            self._checked(['docker', 'exec', '-i', self.db_id, 'psql', '-U', 'shturman_test_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], data=sql.encode())
            prefix = f'postgresql://{self.owner}:{app_pass}@db:5432/'
            values = {'DATABASE_URL': prefix + 'shturman_fixture_app', 'TEST_DATABASE_URL': prefix + self.database_name, 'APP_URL': 'http://127.0.0.1:3100', 'AUTH_SECRET': secrets.token_hex(32), 'TOKEN_ENCRYPTION_KEY': base64.b64encode(secrets.token_bytes(32)).decode(), 'AD_SPENDING_ENABLED': 'false', 'NEXT_TELEMETRY_DISABLED': '1', 'NODE_OPTIONS': '--max-old-space-size=768'}
            for kind in ('LOGIN', 'DIRECT', 'METRIKA'):
                values['YANDEX_' + kind + '_CLIENT_ID'] = '1' * 32
                values['YANDEX_' + kind + '_CLIENT_SECRET'] = 'fixture-not-a-real-provider-secret'
            env = self.work / 'test.env'
            self._private_write(env, ''.join(key + '=' + value + '\n' for key, value in values.items()))
            if self.log_path.exists():
                shutil.copyfile(self.log_path, self.work / 'previous-build.log')
                (self.work / 'previous-build.log').chmod(0o600)
            command = ['docker', 'run', '--rm', '--name', self.node_name, '--label', label, '--memory=1024m', '--memory-swap=1536m', '--cpus=0.6', '--pids-limit=128', '--network', self.network_name, '--env-file', str(env), '--mount', f'type=bind,src={self.source},dst=/app', '--workdir', '/app', NODE_IMAGE, 'sh', '-ec', self.steps]
            self.started_node = True
            with self.log_path.open('wb') as log:
                self.log_path.chmod(0o600)
                exit_code = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, timeout=self.timeout_seconds).returncode
        except Exception as failure:
            error = type(failure).__name__
            print('Сборка остановлена: ' + str(failure) if isinstance(failure, (ValueError, RuntimeError)) else 'Не удалось подготовить или выполнить изолированную сборку')
        finally:
            actions = []
            if self.started_node:
                actions.append(lambda: self._cleanup_container(self.node_name))
            if self.started_db:
                actions.append(lambda: self._cleanup_container(self.db_name))
            if self.started_network:
                actions.append(self._cleanup_network)
            for action in actions:
                try:
                    action()
                except Exception:
                    self.cleanup_errors.append('Не удалось безопасно очистить собственный объект; подробности в каталоге проверки')
            if created_work:
                self._private_write(self.work / 'receipt.json', json.dumps({'exitCode': exit_code, 'error': error, 'cleanupErrors': self.cleanup_errors, 'database': self.database_name, 'runId': self.run_id}, indent=2))
            if self.cleanup_errors:
                print('Очистка не завершена. Проверьте ' + str(self.work / 'receipt.json'))
        return exit_code if exit_code else (1 if self.cleanup_errors else 0)
