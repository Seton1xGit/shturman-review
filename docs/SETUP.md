# Установка «Штурмана»

Инструкция для отдельного экземпляра сервиса. Ограничения текущей версии перечислены в docs/REVIEW_SCOPE.md. Необязательное подключение браузера экспериментов через QR описано отдельно в docs/ab/BROWSER_CONNECTION.md.

## Предварительные условия

Linux, Python 3.11 или новее, Docker с Compose, Git и доступ к npm/Docker Hub. Проверяющий сценарий требует минимум 1792 МиБ свободной памяти вместе со свободной подкачкой и 2 ГиБ свободного диска. Он создаёт собственные контейнер, сеть и данные тестовой PostgreSQL; рабочую базу для тестов не использует. Порог — условие запуска, а не гарантия достаточности ресурсов при любой соседней нагрузке.

## 1. Каталог и исходники

Администратор создаёт /opt/reklamny-shturman и передаёт его пользователю развёртывания. Далее команды выполняются этим пользователем с доступом к Docker:

```sh
git clone REPOSITORY_URL /opt/reklamny-shturman/source
cp /opt/reklamny-shturman/source/compose.yaml /opt/reklamny-shturman/compose.yaml
cp /opt/reklamny-shturman/source/.env.example /opt/reklamny-shturman/.env
chmod 600 /opt/reklamny-shturman/.env
cd /opt/reklamny-shturman
```

Архив исходников можно извлечь вместо Git в тот же source. В нём не должно быть чужой .env, данных, node_modules или .next. Сохраняйте номер выпуска и прежний образ для возврата.

## 2. Закрытые настройки

В /opt/reklamny-shturman/.env заполните:

- POSTGRES_PASSWORD: новый пароль администратора собственной PostgreSQL.
- AUTH_SECRET: отдельный случайный секрет, например результат `python3 -c 'import secrets; print(secrets.token_hex(32))'`.
- TOKEN_ENCRYPTION_KEY: отдельные 32 случайных байта в base64: `python3 -c 'import base64,secrets; print(base64.b64encode(secrets.token_bytes(32)).decode())'`.
- DATABASE_URL=postgresql://shturman_app:APP_PASSWORD@db:5432/shturman. Вместо APP_PASSWORD нужен отдельный новый пароль приложения. Шестнадцатеричные символы не требуют кодирования URL.
- APP_URL=http://127.0.0.1:3100 для закрытой проверки; окончательный HTTPS-адрес для публичного входа.
- AD_SPENDING_ENABLED=false, DIRECT_CONNECTION_MODE=api, BROWSER_DESKTOP_ENABLED=false.

Не сохраняйте значения в Git или отчётах. Не меняйте ключ шифрования после подключения кабинетов без отдельного переноса зашифрованных данных.

Приложения Яндекса задаются через пары YANDEX_LOGIN_CLIENT_ID/YANDEX_LOGIN_CLIENT_SECRET, YANDEX_DIRECT_CLIENT_ID/YANDEX_DIRECT_CLIENT_SECRET, YANDEX_METRIKA_CLIENT_ID/YANDEX_METRIKA_CLIENT_SECRET. В начале они могут быть пустыми: настоящий вход тогда недоступен. Код при замене приложений не меняется.

Для входа зарегистрируйте точный адрес ${APP_URL}/api/auth/callback/yandex по docs/YANDEX_LOGIN_REGISTRATION.md. Настройка Директа и Метрики — docs/YANDEX_SETUP.md. Текущий Директ подключается через обычную ссылку Яндекса и код разрешения. Это не автоматический возврат браузера. Отдельный серверный рабочий стол для обычного подключения не требуется; службы профилей browser/desktop не запускайте.

YANDEX_DIRECT_VERIFIED_TERMS оставьте пустым до проверки полного состава начислений конкретного договора. Формат — docs/BUDGET_SAFETY.md. Пустое значение запрещает финансовый допуск даже при включённом флаге расходов. Синтетические условия из тестов нельзя переносить в рабочую .env.

## 3. Своя база и ограниченная роль

```sh
docker compose config --quiet
docker compose up -d --wait db
docker compose exec db psql -U shturman -d shturman
```

В psql один раз выполните:

```sql
CREATE ROLE shturman_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\password shturman_app
GRANT USAGE, CREATE ON SCHEMA public TO shturman_app;
\q
```

По скрытому приглашению введите пароль приложения из DATABASE_URL. Основная база создаётся собственным контейнером по Compose. Не создавайте тестовую базу в рабочем контейнере: сценарий создаст её в отдельной PostgreSQL. Не повторяйте создание существующей роли. Смена POSTGRES_PASSWORD в файле не меняет пароль уже существующей роли в сохранённом томе.

## 4. Проверки, сборка и запуск

Каждая команда должна закончиться без ошибки до следующей:

```sh
python3 /opt/reklamny-shturman/source/scripts/server-build.py --deployment-root /opt/reklamny-shturman --test-database-cpus 1 --checks-timeout 7200
docker compose --project-directory /opt/reklamny-shturman build app
docker compose --project-directory /opt/reklamny-shturman run --rm --no-deps app node --import tsx scripts/migrate.ts
docker compose --project-directory /opt/reklamny-shturman up -d --wait --wait-timeout 120 app worker
curl --fail http://127.0.0.1:3100/api/health
```

Ожидается {"status":"ok"} и здоровые app, worker, db. Сборка проверяет Python, весь основной набор, стиль и типы, создаёт сборку и удаляет прямые зависимости разработки. Результат — /opt/reklamny-shturman/build.log. Отдельные тестовые контейнеры удаляются после проверки их принадлежности. Хранение результатов описано в docs/TESTING.md.

В приведённой команде отдельной тестовой базе разрешено использовать до одного ядра, а всему прогону — до двух часов. Это пределы, не обещание длительности. Сроки отдельных тестов не увеличиваются; память тестовой базы остаётся 512 МиБ. Без этих параметров сохраняются прежние 0.4 ядра и один час. Для одновременной проверки рядом с рабочим сервисом желательно два процессорных ядра. Новые параметры проверяются до обращения к Docker; недопустимые значения не запускают окружение.

Для проверок без пересборки существует --checks-only. После него перед упаковкой нужна полная успешная сборка, чтобы зависимости разработки не попали в рабочий образ.

## 5. Публичный вход и эксплуатация

Порты приложения и PostgreSQL слушают только 127.0.0.1. Для публичного сайта нужен HTTPS-маршрут вашего веб-сервера на локальный порт приложения. Настройка HTTPS описана в docs/HTTPS.md. Используйте собственное имя сайта и отдельные настройки веб-сервера. Сначала сертификат и зарегистрированный адрес возврата, затем окончательный APP_URL.

После изменения закрытых параметров выполните:

```sh
docker compose --project-directory /opt/reklamny-shturman up -d --no-deps --force-recreate app worker
```

Снова проверьте здоровье, настоящий вход, подключение собственного кабинета и счётчика. Резервное копирование и восстановление — docs/OPERATIONS.md. Приложение не пополняет рекламный кабинет.

У второго экземпляра должны быть свои COMPOSE_PROJECT_NAME, SHTURMAN_APP_IMAGE, SHTURMAN_APP_PORT, SHTURMAN_DB_PORT, .env и source. Путь меняется через --deployment-root; сеть и том выводятся из отдельного имени Compose. Внутренние порты остаются 3000/5432. Новые порты заранее проверьте свободными.

Успешная установка не подтверждает живую рекламную приёмку. До расходов нужны реальная разрешённая услуга и сайт, аналитика, подтверждённые начисления договора и разрешённая сумма. Перечень приёмки — docs/REVIEW_SCOPE.md.
